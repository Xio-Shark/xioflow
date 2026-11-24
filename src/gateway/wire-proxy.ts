import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type {
  InterruptedToolRecord,
  ParsedToolCall,
  ParsedWireRequest,
  RecordedGatewayTurn,
  ShellExecRequest,
  ShellExecResponse,
  ShellToolInfo,
  WireProtocolName,
  WireProxyHandle,
  WireProxyOptions,
  WireStreamWriter,
} from './wire-types.js';
import {
  detectWireProtocol,
  injectContextNotice,
  injectInterruptedToolAccount,
  openWireStream,
  parseWireRequest,
  parseWireResponse,
  resolveToolCall,
  sendJson,
  serveAuxResponse,
} from './wire-protocol.js';

export * from './wire-types.js';
export * from './wire-protocol.js';

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function resolveUpstreamBase(
  upstreamUrl: WireProxyOptions['upstreamUrl'],
  wire?: WireProtocolName
): string | undefined {
  if (!upstreamUrl) return undefined;
  if (typeof upstreamUrl === 'string') return upstreamUrl.replace(/\/+$/, '');
  if (wire && upstreamUrl[wire]) return upstreamUrl[wire]!.replace(/\/+$/, '');
  return upstreamUrl.default?.replace(/\/+$/, '');
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function gatewayStateFilePath(domainPath: string): string {
  return path.join(domainPath, 'gateway-state.json');
}

export function readGatewayInterruptedTool(domainPath: string): InterruptedToolRecord | undefined {
  try {
    const file = gatewayStateFilePath(domainPath);
    if (!fs.existsSync(file)) return undefined;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data.interruptedToolCall ?? data.inFlightToolCall ?? undefined;
  } catch {
    return undefined;
  }
}

export function redactPromptText(text: string): string {
  if (!text) return '';
  const digest = crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
  const bytes = Buffer.byteLength(text, 'utf8');
  return `[redacted:sha256=${digest}:bytes=${bytes}]`;
}

export function redactTurnForPersistence(turn: RecordedGatewayTurn): RecordedGatewayTurn {
  if (turn.promptsRedacted) return turn;
  const rawReqStr = JSON.stringify(turn.requestBody ?? {});
  const reqDigest = crypto.createHash('sha256').update(rawReqStr, 'utf8').digest('hex').slice(0, 16);
  return {
    ...turn,
    promptsRedacted: true,
    requestBody: {
      redacted: true,
      sha256: reqDigest,
      byteLength: Buffer.byteLength(rawReqStr, 'utf8'),
    },
    parsedRequest: {
      ...turn.parsedRequest,
      conversation: Array.isArray(turn.parsedRequest?.conversation)
        ? turn.parsedRequest.conversation.map((item) => ({
            redacted: true,
            sha256: crypto
              .createHash('sha256')
              .update(JSON.stringify(item ?? null), 'utf8')
              .digest('hex')
              .slice(0, 16),
          }))
        : [],
      toolResults: Array.isArray(turn.parsedRequest?.toolResults)
        ? turn.parsedRequest.toolResults.map((r) => ({
            ...r,
            text: redactPromptText(r.text),
          }))
        : [],
    },
    rawResponseBody: '',
    parsedResponse: {
      ...turn.parsedResponse,
      text: turn.parsedResponse?.text ? redactPromptText(turn.parsedResponse.text) : '',
    },
  };
}

export function writeGatewayInFlightTool(
  domainPath: string,
  inFlightToolCall: InterruptedToolRecord | null,
  interruptedToolCall: InterruptedToolRecord | null = null
): void {
  try {
    fs.mkdirSync(domainPath, { recursive: true });
    const file = gatewayStateFilePath(domainPath);
    fs.writeFileSync(
      file,
      JSON.stringify({ inFlightToolCall, interruptedToolCall, updatedAt: new Date().toISOString() }, null, 2)
    );
  } catch {}
}

export async function startWireProxy(options: WireProxyOptions = {}): Promise<WireProxyHandle> {
  const events = new EventEmitter();
  const state = {
    requests: 0,
    mainRequests: 0,
    upstreamRequests: 0,
    cacheHits304: 0,
    cursor: 0,
    tapeExhausted: false,
    adapterNeeded: false,
    shellTool: undefined as ShellToolInfo | undefined,
    turns: [] as RecordedGatewayTurn[],
  };

  const domainPath = options.domain?.domainPath ?? (options.domainPath ? path.resolve(options.domainPath) : undefined);
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const runId = options.runId ?? 'gateway-run';
  const turnByConversation = new Map<string, number>();
  const barriers = new Map<string, { promise: Promise<void>; release: () => void }>();
  let activeToolCall: ParsedToolCall | undefined;
  let pendingInterrupted: InterruptedToolRecord | undefined = domainPath
    ? readGatewayInterruptedTool(domainPath)
    : undefined;

  const recordTranscript = (entry: Record<string, unknown>) => {
    if (!options.transcriptPath) return;
    fs.mkdirSync(path.dirname(options.transcriptPath), { recursive: true, mode: 0o700 });
    const sanitized = options.persistRawPrompts
      ? entry
      : (() => {
          const copy = { ...entry };
          if ('body' in copy) {
            copy.body = { redacted: true };
          }
          if ('served' in copy) {
            delete copy.served;
          }
          return copy;
        })();
    fs.appendFileSync(options.transcriptPath, `${JSON.stringify(sanitized)}\n`, { mode: 0o600 });
  };

  const recordJournal = (type: string, payload: Record<string, unknown>): number | undefined => {
    if (!options.domain) return undefined;
    return options.domain.getStore().recordJournalEvent({
      domainId: options.domain.domainId,
      runId,
      type,
      payload,
      timestamp: new Date().toISOString(),
    });
  };

  const barrier = (id: string) => {
    if (!barriers.has(id)) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      barriers.set(id, { promise, release });
    }
    return barriers.get(id)!;
  };

  async function serveTapeTurn(
    wire: WireProtocolName,
    res: http.ServerResponse,
    body: any,
    turnIndex: number,
    parsed: ParsedWireRequest
  ): Promise<{ served: any[]; rawBody: string; status: number }> {
    const served: any[] = [];
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    (res as any).write = (chunk: any, ...rest: any[]) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return origWrite(chunk, ...rest);
    };
    (res as any).end = (chunk?: any, ...rest: any[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return origEnd(chunk, ...rest);
    };

    const turn = options.tape?.turns[turnIndex];
    let writer: WireStreamWriter | undefined;
    const out = () => (writer ??= openWireStream(wire, res, body, { 'x-xio-cache': 'MISS' }));
    if (!turn) {
      state.tapeExhausted = true;
      out().text('[xf-audit: tape exhausted]');
      out().end();
      return { served: ['tape_exhausted'], rawBody: Buffer.concat(chunks).toString('utf8'), status: 200 };
    }
    let calls = 0;
    for (const step of turn.steps) {
      if (res.destroyed) {
        served.push('client_gone');
        break;
      }
      if (step.type === 'delta') {
        if (step.channel !== 'thinking') {
          for (const chunk of step.chunks ?? []) out().text(chunk);
        }
        served.push('delta');
      } else if (step.type === 'tool_call') {
        const call = resolveToolCall(step, parsed.shellTool);
        if (!call) {
          state.adapterNeeded = true;
          out().text('[xf-audit: this harness offered no shell tool the endpoint recognises]');
          served.push('adapter_needed');
          break;
        }
        const id = step.id ?? `call_xf_${turnIndex}_${calls++}`;
        out().toolCall({ id, name: call.name, args: call.args });
        served.push({ tool_call: call.name, id, args: call.args });
      } else if (step.type === 'hang') {
        await sleep(step.ms);
        served.push('hang');
      } else if (step.type === 'barrier') {
        events.emit('barrier', { id: step.id, turn: turnIndex });
        await Promise.race([barrier(step.id).promise, new Promise<void>((resolve) => res.once('close', () => resolve()))]);
        served.push({ barrier: step.id });
      } else if (step.type === 'error') {
        served.push({ error: step.class });
        const status = step.status ?? 500;
        if (step.class === 'disconnect' || res.headersSent) res.destroy();
        else sendJson(res, status, { error: { message: step.message ?? 'xf-audit injected error', type: step.class } });
        return { served, rawBody: Buffer.concat(chunks).toString('utf8'), status };
      } else if (step.type === 'done') {
        break;
      }
    }
    if (!res.destroyed) out().end();
    return { served, rawBody: Buffer.concat(chunks).toString('utf8'), status: 200 };
  }

  async function forwardToUpstream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBody: string,
    wire?: WireProtocolName,
    extraResponseHeaders: Record<string, string> = {}
  ): Promise<{ status: number; headers: Record<string, string>; rawBody: string }> {
    const upstreamBase = resolveUpstreamBase(options.upstreamUrl, wire);
    if (!upstreamBase) {
      throw new Error(`No upstream URL configured for wire protocol "${wire ?? 'unknown'}"`);
    }
    // Avoid duplicating /v1 if upstreamBase already ends with /v1 and req.url starts with /v1/
    let reqPath = req.url ?? '/';
    if (upstreamBase.endsWith('/v1') && reqPath.startsWith('/v1/')) {
      reqPath = reqPath.slice(3);
    }
    const targetUrl = `${upstreamBase}${reqPath}`;
    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!v || k === 'host' || k === 'content-length' || k === 'connection') continue;
      forwardHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
    }

    state.upstreamRequests++;
    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.once('close', onClose);
    try {
      const upstreamRes = await fetch(targetUrl, {
        method: req.method ?? 'POST',
        headers: forwardHeaders,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : rawBody,
        signal: abortController.signal,
      });

      const responseHeaders: Record<string, string> = { ...extraResponseHeaders };
      upstreamRes.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === 'content-encoding' || lower === 'transfer-encoding' || lower === 'content-length') return;
        responseHeaders[lower] = value;
      });
      res.writeHead(upstreamRes.status, responseHeaders);

      const chunks: Buffer[] = [];
      if (upstreamRes.body) {
        const reader = upstreamRes.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            const buf = Buffer.from(value);
            chunks.push(buf);
            if (!res.writableEnded && !res.destroyed) res.write(buf);
          }
        }
      }
      if (!res.writableEnded && !res.destroyed) res.end();
      return {
        status: upstreamRes.status,
        headers: responseHeaders,
        rawBody: Buffer.concat(chunks).toString('utf8'),
      };
    } finally {
      res.off('close', onClose);
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    // Virtual kernel introspection endpoint (/proc equivalent for wrapped agents)
    if (req.method === 'GET' && url.pathname === '/__xio_proc') {
      sendJson(res, 200, {
        kernel: '@xioflow/kernel',
        runId: options.runId ?? 'default',
        domainId: options.domain?.domainId ?? options.domainId ?? 'default',
        workspaceRoot,
        gateway: {
          requests: state.requests,
          mainRequests: state.mainRequests,
          upstreamRequests: state.upstreamRequests,
          cacheHits304: state.cacheHits304,
          turns: state.turns.length,
        },
        activeToolCall: activeToolCall ?? null,
        ...(options.getKernelStatus?.() ?? {}),
      });
      return;
    }

    // Internal shell-shim IPC endpoint
    if (req.method === 'POST' && url.pathname === '/__xio_exec') {
      try {
        const raw = await readBody(req);
        const execReq = JSON.parse(raw) as ShellExecRequest;
        if (!options.onShellExec) {
          sendJson(res, 501, { error: 'Shell execution handler not configured' });
          return;
        }
        if (domainPath) {
          writeGatewayInFlightTool(domainPath, {
            callId: activeToolCall?.id ?? `call_exec_${state.requests + 1}`,
            name: activeToolCall?.name ?? 'bash',
            args: activeToolCall?.args ?? { command: execReq.command },
            wire: state.turns.at(-1)?.wire ?? 'chat-completions',
            turnIndex: Math.max(0, state.cursor - 1),
            startedAt: new Date().toISOString(),
          });
        }
        let execDone = false;
        const onExecClientClose = () => {
          if (!execDone) {
            Promise.resolve(options.onBeforeMainRequest?.()).catch(() => {});
          }
        };
        res.once('close', onExecClientClose);
        let execRes: ShellExecResponse;
        try {
          execRes = await options.onShellExec(execReq, activeToolCall);
        } finally {
          execDone = true;
          res.off('close', onExecClientClose);
        }
        if (domainPath) {
          writeGatewayInFlightTool(domainPath, null, null);
        }
        const lastTurn = state.turns.at(-1);
        if (lastTurn && execRes.opId) {
          recordJournal('GATEWAY_TURN_TOOL_EXECUTED', {
            turnIndex: lastTurn.turnIndex,
            opId: execRes.opId,
            callId: activeToolCall?.id,
            command: execReq.command,
            exitCode: execRes.exitCode,
            readFiles: execRes.readSet ?? [],
            writeFiles: execRes.writeSet ?? [],
            deletedFiles: execRes.deleteSet ?? [],
            deniedFiles: execRes.deniedSet ?? [],
          });
        }
        sendJson(res, 200, execRes);
      } catch (err: any) {
        sendJson(res, 500, { error: err?.message ?? String(err) });
      }
      return;
    }

    const seq = ++state.requests;
    const at = Date.now();
    let raw: string;
    try {
      raw = await readBody(req);
    } catch {
      return;
    }

    const base = {
      seq,
      at,
      method: req.method,
      url: req.url,
      userAgent: req.headers['user-agent'] ?? '',
      bodyBytes: raw.length,
    };

    const wire = detectWireProtocol(req.method, url.pathname);
    try {
      if (!wire) {
        recordTranscript({ ...base, kind: 'other' });
        events.emit('request', { ...base, kind: 'other' });
        if (resolveUpstreamBase(options.upstreamUrl)) {
          await forwardToUpstream(req, res, raw);
          return;
        }
        if (req.method === 'HEAD' || req.method === 'GET') {
          res.writeHead(200);
          res.end();
          return;
        }
        if (url.pathname.endsWith('/count_tokens')) {
          sendJson(res, 200, { input_tokens: 100 });
          return;
        }
        sendJson(res, 404, {
          error: { message: `xioflow wire-proxy: no handler for ${req.method} ${url.pathname}`, type: 'not_found' },
        });
        return;
      }

      const body = JSON.parse(raw);
      const parsed = parseWireRequest(req.method, url.pathname, body, url)!;
      if (!parsed.main) {
        recordTranscript({ ...base, wire, kind: 'aux', model: parsed.model, body });
        events.emit('request', { ...base, wire, kind: 'aux' });
        if (resolveUpstreamBase(options.upstreamUrl, wire) && !options.tape) {
          await forwardToUpstream(req, res, raw, wire);
          return;
        }
        serveAuxResponse(wire, res, body, url);
        return;
      }

      await options.onBeforeMainRequest?.();
      state.shellTool ??= parsed.shellTool;
      state.mainRequests++;

      // Clear any previous in-flight tool call if its result has now been reported by the harness
      if (activeToolCall && parsed.toolResults.some((r) => r.callId === activeToolCall?.id)) {
        activeToolCall = undefined;
        if (domainPath) writeGatewayInFlightTool(domainPath, null, null);
      }

      // If a previous launch crashed mid-tool, inject/enrich the interrupted tool call account once
      if (pendingInterrupted) {
        injectInterruptedToolAccount(wire, body, parsed, pendingInterrupted);
        raw = JSON.stringify(body);
        pendingInterrupted = undefined;
        if (domainPath) writeGatewayInFlightTool(domainPath, null, null);
      }

      const conversationKey = crypto.createHash('sha256').update(JSON.stringify(parsed.conversation)).digest('hex');
      const replay = turnByConversation.has(conversationKey);
      const turnIndex = replay ? turnByConversation.get(conversationKey)! : state.cursor++;
      turnByConversation.set(conversationKey, turnIndex);

      const turnSnap = await options.captureTurnSnapshot?.(turnIndex);

      const info = {
        ...base,
        wire,
        kind: 'main',
        turn: turnIndex,
        replay,
        model: parsed.model,
        tools: parsed.tools.map((t) => t.name),
        shellTool: parsed.shellTool,
        toolCalls: parsed.toolCalls,
        toolResults: parsed.toolResults,
      };
      recordTranscript({ ...info, body });
      events.emit('request', info);

      recordJournal('GATEWAY_TURN_STARTED', {
        turnIndex,
        wire,
        model: parsed.model,
        conversationKey,
        toolResultsCount: parsed.toolResults.length,
        snapshotId: turnSnap?.snapshotId,
        snapshotJournalSeq: turnSnap?.journalSeq,
        treeFingerprint: turnSnap?.treeFingerprint,
      });

      // Check P2 HTTP-304 Causal Fast-Forward Cache
      if (options.http304Cache) {
        const lookup = await options.http304Cache.lookup({
          turnIndex,
          parsed,
          body,
          workspaceRoot,
        });
        if (lookup.hit && lookup.cachedTurn) {
          state.cacheHits304++;
          const cached = lookup.cachedTurn;
          const headers: Record<string, string> = {
            ...cached.responseHeaders,
            'x-xio-cache': 'HIT-304',
            etag: lookup.etag,
            ...(lookup.cutoffUsed ? { 'x-xio-early-cutoff': 'true' } : {}),
          };

          const mappedToolCalls: ParsedToolCall[] = cached.parsedResponse.toolCalls.map((tc) => {
            if (
              parsed.shellTool &&
              cached.parsedRequest?.shellTool &&
              tc.name === cached.parsedRequest.shellTool.name
            ) {
              const args = { ...(tc.args ?? {}) };
              const oldKey = cached.parsedRequest.shellTool.commandParam;
              const newKey = parsed.shellTool.commandParam;
              if (oldKey !== newKey && oldKey in args) {
                args[newKey] = args[oldKey];
                delete args[oldKey];
              }
              return { ...tc, name: parsed.shellTool.name, args };
            }
            return tc;
          });

          if (cached.wire === wire && cached.rawResponseBody && !cached.promptsRedacted) {
            res.writeHead(cached.responseStatus, headers);
            res.end(cached.rawResponseBody);
          } else {
            // Cross-protocol (or redacted-raw-body) 304 fast-forward: transcode structured turn into target wire protocol SSE stream
            const writer = openWireStream(wire, res, body, {
              'x-xio-cache': 'HIT-304',
              etag: lookup.etag,
              ...(lookup.cutoffUsed ? { 'x-xio-early-cutoff': 'true' } : {}),
            });
            if (cached.parsedResponse.text && !cached.promptsRedacted) {
              writer.text(cached.parsedResponse.text);
            }
            for (const tc of mappedToolCalls) {
              writer.toolCall({ id: tc.id, name: tc.name, args: tc.args ?? {} });
            }
            writer.end();
          }

          const firstCall = mappedToolCalls[0];
          activeToolCall = firstCall;
          if (firstCall && domainPath) {
            writeGatewayInFlightTool(domainPath, {
              callId: firstCall.id,
              name: firstCall.name,
              args: firstCall.args ?? {},
              wire,
              turnIndex,
              startedAt: new Date().toISOString(),
            });
          }

          const snapshotId = turnSnap?.snapshotId ?? cached.snapshotId;
          const snapshotJournalSeq = turnSnap?.journalSeq ?? cached.snapshotJournalSeq;
          const treeFingerprint = turnSnap?.treeFingerprint ?? cached.treeFingerprint;

          const seqAfter = recordJournal('GATEWAY_TURN_COMPLETED', {
            turnIndex,
            wire,
            model: parsed.model,
            cacheStatus: 'HIT-304',
            etag: lookup.etag,
            cutoffUsed: Boolean(lookup.cutoffUsed),
            snapshotId,
            snapshotJournalSeq,
            treeFingerprint,
            toolCalls: mappedToolCalls,
            usage: { inputTokens: 0, outputTokens: 0 },
          });

          const replayedTurn: RecordedGatewayTurn = {
            ...cached,
            turnIndex,
            wire,
            model: parsed.model || cached.model,
            cacheStatus: 'HIT-304',
            etag: lookup.etag,
            cutoffUsed: lookup.cutoffUsed,
            snapshotId,
            snapshotJournalSeq,
            treeFingerprint,
            journalSeq: seqAfter,
            timestamp: new Date().toISOString(),
          };
          state.turns.push(replayedTurn);
          await options.onTurnCompleted?.(replayedTurn);
          recordTranscript({ seq, at: Date.now(), kind: 'response', turn: turnIndex, cacheStatus: 'HIT-304' });
          events.emit('turn', { seq, turn: turnIndex, cacheStatus: 'HIT-304', at: Date.now() });
          return;
        }
        // Cache miss: inject delta or stale context notice if present
        const combinedNotice = [lookup.deltaNotice, lookup.staleNotice].filter(Boolean).join('\n');
        if (combinedNotice) {
          injectContextNotice(wire, body, combinedNotice);
          raw = JSON.stringify(body);
        }
      }

      let rawResponseBody = '';
      let responseStatus = 200;
      let responseHeaders: Record<string, string> = { 'content-type': 'text/event-stream', 'x-xio-cache': 'MISS' };
      let served: any[] = [];

      if (options.tape) {
        const tapeOut = await serveTapeTurn(wire, res, body, turnIndex, parsed);
        rawResponseBody = tapeOut.rawBody;
        responseStatus = tapeOut.status;
        served = tapeOut.served;
      } else {
        const upOut = await forwardToUpstream(req, res, raw, wire, { 'x-xio-cache': 'MISS' });
        rawResponseBody = upOut.rawBody;
        responseStatus = upOut.status;
        responseHeaders = upOut.headers;
      }

      const parsedResponse = parseWireResponse(wire, rawResponseBody);
      for (const tc of parsedResponse.toolCalls) {
        recordJournal('GATEWAY_TOOL_CALL', {
          turnIndex,
          callId: tc.id,
          name: tc.name,
          args: tc.args ?? {},
          timeoutMs: tc.timeoutMs,
        });
      }

      const firstCall = parsedResponse.toolCalls[0];
      activeToolCall = firstCall;
      if (firstCall && domainPath) {
        writeGatewayInFlightTool(domainPath, {
          callId: firstCall.id,
          name: firstCall.name,
          args: firstCall.args ?? {},
          wire,
          turnIndex,
          startedAt: new Date().toISOString(),
        });
      }

      const recordedTurn: RecordedGatewayTurn = {
        turnIndex,
        wire,
        model: parsed.model,
        requestPath: url.pathname + url.search,
        requestBody: body,
        parsedRequest: parsed,
        responseStatus,
        responseHeaders,
        rawResponseBody,
        parsedResponse,
        cacheStatus: 'MISS',
        snapshotId: turnSnap?.snapshotId,
        snapshotJournalSeq: turnSnap?.journalSeq,
        treeFingerprint: turnSnap?.treeFingerprint,
        opIds: [],
        readFiles: [],
        writeFiles: [],
        deletedFiles: [],
        deniedFiles: [],
        toolExecutions: [],
        timestamp: new Date().toISOString(),
      };

      if (options.http304Cache && responseStatus >= 200 && responseStatus < 300) {
        const stored = await options.http304Cache.recordTurn(recordedTurn, workspaceRoot);
        recordedTurn.etag = stored.etag;
      }

      const seqAfter = recordJournal('GATEWAY_TURN_COMPLETED', {
        turnIndex,
        wire,
        model: parsed.model,
        cacheStatus: 'MISS',
        etag: recordedTurn.etag,
        snapshotId: turnSnap?.snapshotId,
        snapshotJournalSeq: turnSnap?.journalSeq,
        treeFingerprint: turnSnap?.treeFingerprint,
        toolCalls: parsedResponse.toolCalls,
        usage: parsedResponse.usage,
      });
      recordedTurn.journalSeq = seqAfter;

      state.turns.push(recordedTurn);
      await options.onTurnCompleted?.(recordedTurn);

      recordTranscript({ seq, at: Date.now(), kind: 'response', turn: turnIndex, served, cacheStatus: 'MISS' });
      events.emit('turn', { seq, turn: turnIndex, served, cacheStatus: 'MISS', at: Date.now() });
    } catch (err: any) {
      recordTranscript({ ...base, kind: 'endpoint_error', error: String(err?.stack ?? err) });
      events.emit('endpoint-error', err);
      if (!res.headersSent) {
        sendJson(res, 400, {
          error: { message: `xioflow wire-proxy error: ${err?.message ?? String(err)}`, type: 'invalid_request_error' },
        });
      } else {
        res.destroy();
      }
    }
  });

  server.on('clientError', (_err, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    events,
    state,
    getActiveToolCall: () => activeToolCall,
    clearActiveToolCall(callId?: string) {
      if (!callId || activeToolCall?.id === callId) {
        activeToolCall = undefined;
        if (domainPath) writeGatewayInFlightTool(domainPath, null, null);
      }
    },
    release: (id: string) => barrier(id).release(),
    async close() {
      for (const { release } of barriers.values()) release();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
