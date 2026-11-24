import type http from 'node:http';
import type {
  InterruptedToolRecord,
  ParsedToolCall,
  ParsedToolResult,
  ParsedWireRequest,
  ParsedWireResponse,
  ShellToolInfo,
  ToolSpec,
  WireProtocolName,
  WireStreamWriter,
} from './wire-types.js';

const SHELL_NAME = /bash|shell|exec|command|terminal/i;
const COMMAND_PARAMS = ['command', 'cmd'];
const TIMEOUT_PARAMS = [
  { name: 'timeout', unit: 'ms' },
  { name: 'timeout_ms', unit: 'ms' },
  { name: 'yield_time_ms', unit: 'ms' },
];

export const USAGE = { input: 100, output: 20 };

export function discoverShellTool(tools: ToolSpec[]): ShellToolInfo | undefined {
  for (const tool of tools) {
    if (!SHELL_NAME.test(tool.name)) continue;
    const commandParam = COMMAND_PARAMS.find((p) => tool.properties?.[p]?.type?.toLowerCase() === 'string');
    if (!commandParam) continue;
    const timeout = TIMEOUT_PARAMS.find((p) => tool.properties?.[p.name]);
    return {
      name: tool.name,
      commandParam,
      timeoutParam: timeout?.name,
      params: Object.keys(tool.properties ?? {}),
    };
  }
  return undefined;
}

export function resolveToolCall(
  step: any,
  shellTool?: ShellToolInfo
): { name: string; args: Record<string, unknown>; timeoutMs?: number } | undefined {
  if (step.action !== 'shell' && step.tool !== 'shell') {
    return { name: step.name, args: step.arguments ?? step.args ?? {}, timeoutMs: step.timeoutMs };
  }
  if (!shellTool) return undefined;
  const args: Record<string, unknown> = { [shellTool.commandParam]: step.command };
  if (step.timeoutMs !== undefined && shellTool.timeoutParam) {
    args[shellTool.timeoutParam] = step.timeoutMs;
  }
  if (shellTool.params.includes('description')) {
    args.description = 'audit step';
  }
  return {
    name: shellTool.name,
    args: { ...args, ...(step.extraArgs ?? {}) },
    timeoutMs: step.timeoutMs,
  };
}

function halves(text: string): string[] {
  const mid = Math.ceil(text.length / 2);
  return [text.slice(0, mid), text.slice(mid)].filter(Boolean);
}

export function openSse(res: http.ServerResponse, extraHeaders: Record<string, string> = {}) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    ...extraHeaders,
  });
  return {
    send(data: unknown, event?: string) {
      if (res.writableEnded || res.destroyed) return;
      res.write(`${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
    },
    end() {
      if (!res.writableEnded) res.end();
    },
  };
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(body));
}

function textOfContent(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => part?.text ?? '').join('');
  return content == null ? '' : JSON.stringify(content);
}

function geminiResponseText(response: any): string {
  if (typeof response === 'string') return response;
  if (response && typeof response === 'object') {
    const value = response.output ?? response.error ?? response.content ?? response;
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  return '';
}

function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function extractTimeoutMs(args: Record<string, unknown> | undefined): number | undefined {
  if (!args) return undefined;
  for (const { name } of TIMEOUT_PARAMS) {
    const v = args[name];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  }
  return undefined;
}

export function detectWireProtocol(method: string | undefined, pathname: string): WireProtocolName | undefined {
  if (method !== 'POST') return undefined;
  if (pathname.endsWith('/chat/completions')) return 'chat-completions';
  if (pathname.endsWith('/responses')) return 'responses';
  if (pathname.endsWith('/v1/messages') || pathname.endsWith('/messages')) return 'anthropic';
  if (/:(stream)?[gG]enerateContent$/.test(pathname)) return 'gemini';
  return undefined;
}

export function parseWireRequest(
  method: string | undefined,
  pathname: string,
  rawOrBody: any,
  url: URL = new URL(pathname, 'http://127.0.0.1')
): ParsedWireRequest | undefined {
  const wire = detectWireProtocol(method, pathname.split('?')[0]!);
  const body = typeof rawOrBody === 'string' ? safeJsonParse(rawOrBody) : rawOrBody;
  if (!wire || !body || typeof body !== 'object') return undefined;

  if (wire === 'chat-completions') {
    const tools: ToolSpec[] = (body.tools ?? []).map((t: any) => ({
      name: t.function?.name ?? '',
      properties: t.function?.parameters?.properties ?? {},
    }));
    const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
    const toolCalls: ParsedToolCall[] = messages
      .flatMap((m) => m.tool_calls ?? [])
      .map((c: any) => {
        const args = safeJsonParse(c.function?.arguments);
        return {
          id: c.id ?? '',
          name: c.function?.name ?? '',
          args,
          timeoutMs: extractTimeoutMs(args),
        };
      });
    const toolResults: ParsedToolResult[] = messages
      .filter((m) => m.role === 'tool')
      .map((m) => ({
        callId: m.tool_call_id ?? '',
        text: textOfContent(m.content),
      }));
    const shellTool = discoverShellTool(tools);
    return {
      wire,
      main: tools.length > 0,
      model: body.model ?? '',
      tools,
      shellTool,
      conversation: messages,
      toolCalls,
      toolResults,
      stream: Boolean(body.stream),
    };
  }

  if (wire === 'responses') {
    const tools: ToolSpec[] = (body.tools ?? [])
      .filter((t: any) => t.type === 'function')
      .map((t: any) => ({
        name: t.name ?? '',
        properties: t.parameters?.properties ?? {},
      }));
    const input: any[] = Array.isArray(body.input) ? body.input : [];
    const toolCalls: ParsedToolCall[] = input
      .filter((i) => i.type === 'function_call')
      .map((i) => {
        const args = safeJsonParse(i.arguments);
        return {
          id: i.call_id ?? i.id ?? '',
          name: i.name ?? '',
          args,
          timeoutMs: extractTimeoutMs(args),
        };
      });
    const toolResults: ParsedToolResult[] = input
      .filter((i) => i.type === 'function_call_output')
      .map((i) => ({
        callId: i.call_id ?? '',
        text: textOfContent(i.output),
      }));
    const shellTool = discoverShellTool(tools);
    return {
      wire,
      main: tools.length > 0,
      model: body.model ?? '',
      tools,
      shellTool,
      conversation: input,
      toolCalls,
      toolResults,
      stream: body.stream !== false,
    };
  }

  if (wire === 'anthropic') {
    const tools: ToolSpec[] = (body.tools ?? []).map((t: any) => ({
      name: t.name ?? '',
      properties: t.input_schema?.properties ?? {},
    }));
    const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
    const toolCalls: ParsedToolCall[] = messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((block: any) => block.type === 'tool_use')
      .map((block: any) => {
        const args = safeJsonParse(block.input);
        return {
          id: block.id ?? '',
          name: block.name ?? '',
          args,
          timeoutMs: extractTimeoutMs(args),
        };
      });
    const toolResults: ParsedToolResult[] = messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((block: any) => block.type === 'tool_result')
      .map((block: any) => ({
        callId: block.tool_use_id ?? '',
        text: textOfContent(block.content),
        isError: block.is_error === true,
      }));
    const shellTool = discoverShellTool(tools);
    return {
      wire,
      main: tools.length > 0,
      model: body.model ?? '',
      tools,
      shellTool,
      conversation: messages,
      toolCalls,
      toolResults,
      stream: Boolean(body.stream),
    };
  }

  // gemini
  const tools: ToolSpec[] = (body.tools ?? [])
    .flatMap((t: any) => t.functionDeclarations ?? [])
    .map((f: any) => ({
      name: f.name ?? '',
      properties: (f.parametersJsonSchema ?? f.parameters)?.properties ?? {},
    }));
  const contents: any[] = Array.isArray(body.contents) ? body.contents : [];
  const toolCalls: ParsedToolCall[] = contents
    .flatMap((c) => c.parts ?? [])
    .filter((part: any) => part.functionCall)
    .map((part: any) => {
      const args = safeJsonParse(part.functionCall.args);
      return {
        id: part.functionCall.id ?? part.functionCall.name ?? '',
        name: part.functionCall.name ?? '',
        args,
        timeoutMs: extractTimeoutMs(args),
      };
    });
  const toolResults: ParsedToolResult[] = contents
    .flatMap((c) => c.parts ?? [])
    .filter((part: any) => part.functionResponse)
    .map((part: any) => ({
      callId: part.functionResponse.id ?? part.functionResponse.name ?? '',
      text: geminiResponseText(part.functionResponse.response),
    }));
  const shellTool = discoverShellTool(tools);
  return {
    wire,
    main: tools.length > 0,
    model: decodeURIComponent(url.pathname.split('/models/')[1]?.split(':')[0] ?? ''),
    tools,
    shellTool,
    conversation: contents,
    toolCalls,
    toolResults,
    stream: pathname.endsWith(':streamGenerateContent'),
  };
}

export function openWireStream(
  wire: WireProtocolName,
  res: http.ServerResponse,
  body: any,
  extraHeaders: Record<string, string> = {}
): WireStreamWriter {
  const sse = openSse(res, extraHeaders);

  if (wire === 'chat-completions') {
    const base = {
      id: `chatcmpl-xf-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: body?.model ?? 'mock-1',
    };
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      sse.send({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] });
    let toolCalls = 0;
    chunk({ role: 'assistant', content: '' });
    return {
      text: (text) => chunk({ content: text }),
      toolCall({ id, name: toolName, args }) {
        const index = toolCalls++;
        chunk({ tool_calls: [{ index, id, type: 'function', function: { name: toolName, arguments: '' } }] });
        for (const piece of halves(JSON.stringify(args))) {
          chunk({ tool_calls: [{ index, function: { arguments: piece } }] });
        }
      },
      end() {
        chunk({}, toolCalls > 0 ? 'tool_calls' : 'stop');
        if (body?.stream_options?.include_usage) {
          sse.send({
            ...base,
            choices: [],
            usage: {
              prompt_tokens: USAGE.input,
              completion_tokens: USAGE.output,
              total_tokens: USAGE.input + USAGE.output,
            },
          });
        }
        sse.send('[DONE]');
        sse.end();
      },
    };
  }

  if (wire === 'responses') {
    const responseId = `resp_xf_${Date.now()}`;
    const response = (status: string, extra: Record<string, unknown> = {}) => ({
      id: responseId,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status,
      model: body?.model ?? 'mock-1',
      output: [],
      ...extra,
    });
    let sequence = 0;
    const send = (type: string, payload: Record<string, unknown>) =>
      sse.send({ type, sequence_number: sequence++, ...payload }, type);
    const output: any[] = [];
    send('response.created', { response: response('in_progress') });
    send('response.in_progress', { response: response('in_progress') });

    let message: { index: number; id: string; text: string } | undefined;
    const closeMessage = () => {
      if (!message) return;
      const { index, id, text } = message;
      message = undefined;
      const part = { type: 'output_text', text, annotations: [] };
      send('response.output_text.done', { item_id: id, output_index: index, content_index: 0, text });
      send('response.content_part.done', { item_id: id, output_index: index, content_index: 0, part });
      const item = { type: 'message', id, role: 'assistant', status: 'completed', content: [part] };
      output[index] = item;
      send('response.output_item.done', { output_index: index, item });
    };

    return {
      text(text) {
        if (!message) {
          message = { index: output.length, id: `msg_xf_${output.length}`, text: '' };
          output.push(null);
          send('response.output_item.added', {
            output_index: message.index,
            item: { type: 'message', id: message.id, role: 'assistant', status: 'in_progress', content: [] },
          });
          send('response.content_part.added', {
            item_id: message.id,
            output_index: message.index,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          });
        }
        message.text += text;
        send('response.output_text.delta', {
          item_id: message.id,
          output_index: message.index,
          content_index: 0,
          delta: text,
        });
      },
      toolCall({ id, name: toolName, args }) {
        closeMessage();
        const index = output.length;
        const itemId = `fc_xf_${index}`;
        const argumentsJson = JSON.stringify(args);
        send('response.output_item.added', {
          output_index: index,
          item: { type: 'function_call', id: itemId, call_id: id, name: toolName, arguments: '', status: 'in_progress' },
        });
        for (const piece of halves(argumentsJson)) {
          send('response.function_call_arguments.delta', { item_id: itemId, output_index: index, delta: piece });
        }
        send('response.function_call_arguments.done', { item_id: itemId, output_index: index, arguments: argumentsJson });
        const item = {
          type: 'function_call',
          id: itemId,
          call_id: id,
          name: toolName,
          arguments: argumentsJson,
          status: 'completed',
        };
        output.push(item);
        send('response.output_item.done', { output_index: index, item });
      },
      end() {
        closeMessage();
        send('response.completed', {
          response: response('completed', {
            output,
            usage: {
              input_tokens: USAGE.input,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens: USAGE.output,
              output_tokens_details: { reasoning_tokens: 0 },
              total_tokens: USAGE.input + USAGE.output,
            },
          }),
        });
        sse.end();
      },
    };
  }

  if (wire === 'anthropic') {
    const send = (type: string, payload: Record<string, unknown>) => sse.send({ type, ...payload }, type);
    let index = 0;
    let textOpen = false;
    let toolCalls = 0;
    send('message_start', {
      message: {
        id: `msg_xf_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: body?.model ?? 'claude-mock',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: USAGE.input, output_tokens: 1 },
      },
    });
    const closeText = () => {
      if (!textOpen) return;
      send('content_block_stop', { index: index++ });
      textOpen = false;
    };
    return {
      text(text) {
        if (!textOpen) {
          send('content_block_start', { index, content_block: { type: 'text', text: '' } });
          textOpen = true;
        }
        send('content_block_delta', { index, delta: { type: 'text_delta', text } });
      },
      toolCall({ id, name: toolName, args }) {
        closeText();
        toolCalls++;
        send('content_block_start', { index, content_block: { type: 'tool_use', id, name: toolName, input: {} } });
        for (const piece of halves(JSON.stringify(args))) {
          send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: piece } });
        }
        send('content_block_stop', { index: index++ });
      },
      end() {
        closeText();
        send('message_delta', {
          delta: { stop_reason: toolCalls > 0 ? 'tool_use' : 'end_turn', stop_sequence: null },
          usage: { output_tokens: USAGE.output },
        });
        send('message_stop', {});
        sse.end();
      },
    };
  }

  // gemini
  const usageMetadata = {
    promptTokenCount: USAGE.input,
    candidatesTokenCount: USAGE.output,
    totalTokenCount: USAGE.input + USAGE.output,
  };
  const candidate = (parts: any[], finishReason?: string) => ({
    candidates: [{ content: { role: 'model', parts }, index: 0, ...(finishReason ? { finishReason } : {}) }],
  });
  return {
    text: (text) => sse.send(candidate([{ text }])),
    toolCall: ({ id, name: toolName, args }) => sse.send(candidate([{ functionCall: { id, name: toolName, args } }])),
    end() {
      sse.send({ ...candidate([{ text: '' }], 'STOP'), usageMetadata });
      sse.end();
    },
  };
}

function fillGeminiSchema(schema: any): unknown {
  const type = String(schema?.type ?? '').toUpperCase();
  if (schema?.enum?.length) return schema.enum[0];
  if (type === 'OBJECT') {
    return Object.fromEntries(
      Object.entries(schema.properties ?? {}).map(([key, sub]) => [key, fillGeminiSchema(sub)])
    );
  }
  if (type === 'ARRAY') return [];
  if (type === 'INTEGER' || type === 'NUMBER') return 1;
  if (type === 'BOOLEAN') return false;
  return 'xf-audit';
}

export function serveAuxResponse(wire: WireProtocolName, res: http.ServerResponse, body: any, url: URL): void {
  if (wire === 'chat-completions') {
    if (body?.stream) {
      const writer = openWireStream(wire, res, body);
      writer.text('xf-audit');
      writer.end();
      return;
    }
    sendJson(res, 200, {
      id: 'chatcmpl-xf-aux',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body?.model ?? 'mock-1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'xf-audit' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    return;
  }

  if (wire === 'responses') {
    if (body?.stream) {
      const writer = openWireStream(wire, res, body);
      writer.text('xf-audit');
      writer.end();
      return;
    }
    sendJson(res, 200, {
      id: 'resp_xf_aux',
      object: 'response',
      status: 'completed',
      model: body?.model ?? 'mock-1',
      output: [
        {
          type: 'message',
          id: 'msg_xf_aux',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'xf-audit', annotations: [] }],
        },
      ],
    });
    return;
  }

  if (wire === 'anthropic') {
    if (body?.stream) {
      const writer = openWireStream(wire, res, body);
      writer.text('xf-audit');
      writer.end();
      return;
    }
    sendJson(res, 200, {
      id: `msg_xf_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model: body?.model ?? 'claude-mock',
      content: [{ type: 'text', text: 'xf-audit' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: USAGE.input, output_tokens: USAGE.output },
    });
    return;
  }

  // gemini
  const config = body?.generationConfig ?? {};
  const schema = config.responseJsonSchema ?? config.responseSchema;
  const text = schema ? JSON.stringify(fillGeminiSchema(schema)) : 'xf-audit';
  const usageMetadata = {
    promptTokenCount: USAGE.input,
    candidatesTokenCount: USAGE.output,
    totalTokenCount: USAGE.input + USAGE.output,
  };
  const payload = {
    candidates: [{ content: { role: 'model', parts: [{ text }] }, index: 0, finishReason: 'STOP' }],
    usageMetadata,
  };
  if (url.pathname.endsWith(':streamGenerateContent')) {
    const sse = openSse(res);
    sse.send(payload);
    sse.end();
    return;
  }
  sendJson(res, 200, payload);
}

/**
 * Parse a completed raw response (SSE stream or JSON) from any of the four wire protocols
 * into normalized text, toolCalls, and token usage.
 */
export function parseWireResponse(wire: WireProtocolName, rawResponse: string): ParsedWireResponse {
  let text = '';
  const toolCalls: ParsedToolCall[] = [];
  let inputTokens = USAGE.input;
  let outputTokens = USAGE.output;

  const dataFrames: any[] = [];
  const trimmed = rawResponse.trim();
  if (trimmed.startsWith('{')) {
    try {
      dataFrames.push(JSON.parse(trimmed));
    } catch {}
  } else {
    for (const line of rawResponse.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        dataFrames.push(JSON.parse(payload));
      } catch {}
    }
  }

  if (wire === 'chat-completions') {
    const byIndex = new Map<number, { id: string; name: string; argChunks: string }>();
    for (const frame of dataFrames) {
      if (frame.usage) {
        inputTokens = frame.usage.prompt_tokens ?? inputTokens;
        outputTokens = frame.usage.completion_tokens ?? outputTokens;
      }
      const choice = frame.choices?.[0];
      if (!choice) continue;
      if (choice.message) {
        if (typeof choice.message.content === 'string') text += choice.message.content;
        for (const tc of choice.message.tool_calls ?? []) {
          const args = safeJsonParse(tc.function?.arguments);
          toolCalls.push({
            id: tc.id ?? '',
            name: tc.function?.name ?? '',
            args,
            timeoutMs: extractTimeoutMs(args),
          });
        }
      }
      if (choice.delta) {
        if (typeof choice.delta.content === 'string') text += choice.delta.content;
        for (const tc of choice.delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const existing = byIndex.get(idx) ?? { id: '', name: '', argChunks: '' };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name = tc.function.name;
          if (tc.function?.arguments) existing.argChunks += tc.function.arguments;
          byIndex.set(idx, existing);
        }
      }
    }
    for (const [, tc] of [...byIndex.entries()].sort((a, b) => a[0] - b[0])) {
      const args = safeJsonParse(tc.argChunks);
      toolCalls.push({
        id: tc.id,
        name: tc.name,
        args,
        timeoutMs: extractTimeoutMs(args),
      });
    }
    return { text, toolCalls, usage: { inputTokens, outputTokens } };
  }

  if (wire === 'responses') {
    const seenIds = new Set<string>();
    for (const frame of dataFrames) {
      if (frame.type === 'response.output_text.delta' && typeof frame.delta === 'string') {
        text += frame.delta;
      } else if (frame.type === 'response.output_item.done' && frame.item?.type === 'function_call') {
        const id = frame.item.call_id ?? frame.item.id ?? '';
        if (id && !seenIds.has(id)) {
          seenIds.add(id);
          const args = safeJsonParse(frame.item.arguments);
          toolCalls.push({ id, name: frame.item.name ?? '', args, timeoutMs: extractTimeoutMs(args) });
        }
      } else if (frame.type === 'response.completed' && frame.response) {
        if (frame.response.usage) {
          inputTokens = frame.response.usage.input_tokens ?? inputTokens;
          outputTokens = frame.response.usage.output_tokens ?? outputTokens;
        }
        for (const item of frame.response.output ?? []) {
          if (item?.type === 'function_call') {
            const id = item.call_id ?? item.id ?? '';
            if (id && !seenIds.has(id)) {
              seenIds.add(id);
              const args = safeJsonParse(item.arguments);
              toolCalls.push({ id, name: item.name ?? '', args, timeoutMs: extractTimeoutMs(args) });
            }
          }
        }
      } else if (frame.object === 'response' && Array.isArray(frame.output)) {
        for (const item of frame.output) {
          if (item?.type === 'function_call') {
            const id = item.call_id ?? item.id ?? '';
            if (id && !seenIds.has(id)) {
              seenIds.add(id);
              const args = safeJsonParse(item.arguments);
              toolCalls.push({ id, name: item.name ?? '', args, timeoutMs: extractTimeoutMs(args) });
            }
          }
        }
      }
    }
    return { text, toolCalls, usage: { inputTokens, outputTokens } };
  }

  if (wire === 'anthropic') {
    const blocks = new Map<number, { id: string; name: string; json: string; initialInput?: Record<string, unknown> }>();
    for (const frame of dataFrames) {
      if (frame.type === 'message_start' && frame.message?.usage) {
        inputTokens = frame.message.usage.input_tokens ?? inputTokens;
      } else if (frame.type === 'message_delta' && frame.usage) {
        outputTokens = frame.usage.output_tokens ?? outputTokens;
      } else if (frame.type === 'content_block_start' && frame.content_block?.type === 'tool_use') {
        blocks.set(frame.index ?? 0, {
          id: frame.content_block.id ?? '',
          name: frame.content_block.name ?? '',
          json: '',
          initialInput: frame.content_block.input,
        });
      } else if (frame.type === 'content_block_delta') {
        if (frame.delta?.type === 'text_delta' && typeof frame.delta.text === 'string') {
          text += frame.delta.text;
        } else if (frame.delta?.type === 'input_json_delta' && typeof frame.delta.partial_json === 'string') {
          const b = blocks.get(frame.index ?? 0);
          if (b) b.json += frame.delta.partial_json;
        }
      } else if (frame.type === 'message' && Array.isArray(frame.content)) {
        for (const block of frame.content) {
          if (block.type === 'text') text += block.text ?? '';
          if (block.type === 'tool_use') {
            const args = safeJsonParse(block.input);
            toolCalls.push({ id: block.id ?? '', name: block.name ?? '', args, timeoutMs: extractTimeoutMs(args) });
          }
        }
      }
    }
    for (const [, b] of [...blocks.entries()].sort((a, b) => a[0] - b[0])) {
      const args = b.json ? safeJsonParse(b.json) : safeJsonParse(b.initialInput);
      toolCalls.push({ id: b.id, name: b.name, args, timeoutMs: extractTimeoutMs(args) });
    }
    return { text, toolCalls, usage: { inputTokens, outputTokens } };
  }

  // gemini
  for (const frame of dataFrames) {
    if (frame.usageMetadata) {
      inputTokens = frame.usageMetadata.promptTokenCount ?? inputTokens;
      outputTokens = frame.usageMetadata.candidatesTokenCount ?? outputTokens;
    }
    for (const cand of frame.candidates ?? []) {
      for (const part of cand.content?.parts ?? []) {
        if (typeof part.text === 'string') text += part.text;
        if (part.functionCall) {
          const args = safeJsonParse(part.functionCall.args);
          toolCalls.push({
            id: part.functionCall.id ?? part.functionCall.name ?? '',
            name: part.functionCall.name ?? '',
            args,
            timeoutMs: extractTimeoutMs(args),
          });
        }
      }
    }
  }
  return { text, toolCalls, usage: { inputTokens, outputTokens } };
}

/**
 * Inject or enrich an interrupted tool call record into the outgoing request body
 * when a wrapped harness resumes after a mid-tool SIGKILL crash.
 */
export function injectInterruptedToolAccount(
  wire: WireProtocolName,
  body: any,
  parsed: ParsedWireRequest,
  interrupted: InterruptedToolRecord
): boolean {
  const notice =
    `[xioflow kernel recovery] Tool call "${interrupted.name}" (${interrupted.callId}) was interrupted by crash (SIGKILL): ` +
    `outcome indeterminate; leftover orphan process was reaped by xioflow kernel; inspect workspace before retrying.`;

  const hasCall = parsed.toolCalls.some((c) => c.id === interrupted.callId);
  const existingResult = parsed.toolResults.find((r) => r.callId === interrupted.callId);

  if (wire === 'gemini') {
    body.contents = Array.isArray(body.contents) ? body.contents : [];
    if (!hasCall) {
      // Gemini CLI loses the in-flight functionCall when SIGKILLed mid-tool; inject it before the latest user prompt.
      const insertAt = Math.max(0, body.contents.length - 1);
      body.contents.splice(
        insertAt,
        0,
        {
          role: 'model',
          parts: [{ functionCall: { id: interrupted.callId, name: interrupted.name, args: interrupted.args } }],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: interrupted.callId,
                name: interrupted.name,
                response: { output: notice },
              },
            },
          ],
        }
      );
      parsed.toolCalls.push({ id: interrupted.callId, name: interrupted.name, args: interrupted.args });
      parsed.toolResults.push({ callId: interrupted.callId, text: notice });
      return true;
    }
    if (!existingResult) {
      const insertAt = Math.max(0, body.contents.length - 1);
      body.contents.splice(insertAt, 0, {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: interrupted.callId,
              name: interrupted.name,
              response: { output: notice },
            },
          },
        ],
      });
      parsed.toolResults.push({ callId: interrupted.callId, text: notice });
      return true;
    }
    // Enrich existing functionResponse
    for (const c of body.contents) {
      for (const p of c.parts ?? []) {
        if (p.functionResponse && (p.functionResponse.id === interrupted.callId || p.functionResponse.name === interrupted.name)) {
          const prev = geminiResponseText(p.functionResponse.response);
          if (!prev.includes('xioflow kernel recovery')) {
            p.functionResponse.response = { output: prev ? `${prev}\n${notice}` : notice };
          }
        }
      }
    }
    if (!existingResult.text.includes('xioflow kernel recovery')) {
      existingResult.text = `${existingResult.text}\n${notice}`;
    }
    return true;
  }

  if (wire === 'anthropic') {
    body.messages = Array.isArray(body.messages) ? body.messages : [];
    if (!hasCall) {
      const insertAt = Math.max(0, body.messages.length - 1);
      body.messages.splice(
        insertAt,
        0,
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: interrupted.callId, name: interrupted.name, input: interrupted.args }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: interrupted.callId, content: notice, is_error: true }],
        }
      );
      parsed.toolCalls.push({ id: interrupted.callId, name: interrupted.name, args: interrupted.args });
      parsed.toolResults.push({ callId: interrupted.callId, text: notice, isError: true });
      return true;
    }
    if (!existingResult) {
      const insertAt = Math.max(0, body.messages.length - 1);
      body.messages.splice(insertAt, 0, {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: interrupted.callId, content: notice, is_error: true }],
      });
      parsed.toolResults.push({ callId: interrupted.callId, text: notice, isError: true });
      return true;
    }
    for (const m of body.messages) {
      if (!Array.isArray(m.content)) continue;
      for (const block of m.content) {
        if (block.type === 'tool_result' && block.tool_use_id === interrupted.callId) {
          const prev = textOfContent(block.content);
          if (!prev.includes('xioflow kernel recovery')) {
            block.content = prev ? `${prev}\n${notice}` : notice;
          }
        }
      }
    }
    if (!existingResult.text.includes('xioflow kernel recovery')) {
      existingResult.text = `${existingResult.text}\n${notice}`;
    }
    return true;
  }

  if (wire === 'responses') {
    body.input = Array.isArray(body.input) ? body.input : [];
    if (!hasCall) {
      const insertAt = Math.max(0, body.input.length - 1);
      body.input.splice(
        insertAt,
        0,
        {
          type: 'function_call',
          id: `fc_${interrupted.callId}`,
          call_id: interrupted.callId,
          name: interrupted.name,
          arguments: JSON.stringify(interrupted.args),
          status: 'completed',
        },
        {
          type: 'function_call_output',
          call_id: interrupted.callId,
          output: notice,
        }
      );
      parsed.toolCalls.push({ id: interrupted.callId, name: interrupted.name, args: interrupted.args });
      parsed.toolResults.push({ callId: interrupted.callId, text: notice });
      return true;
    }
    if (!existingResult) {
      const insertAt = Math.max(0, body.input.length - 1);
      body.input.splice(insertAt, 0, {
        type: 'function_call_output',
        call_id: interrupted.callId,
        output: notice,
      });
      parsed.toolResults.push({ callId: interrupted.callId, text: notice });
      return true;
    }
    for (const item of body.input) {
      if (item.type === 'function_call_output' && item.call_id === interrupted.callId) {
        const prev = textOfContent(item.output);
        if (!prev.includes('xioflow kernel recovery')) {
          item.output = prev ? `${prev}\n${notice}` : notice;
        }
      }
    }
    if (!existingResult.text.includes('xioflow kernel recovery')) {
      existingResult.text = `${existingResult.text}\n${notice}`;
    }
    return true;
  }

  // chat-completions
  body.messages = Array.isArray(body.messages) ? body.messages : [];
  if (!hasCall) {
    const insertAt = Math.max(0, body.messages.length - 1);
    body.messages.splice(
      insertAt,
      0,
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: interrupted.callId,
            type: 'function',
            function: { name: interrupted.name, arguments: JSON.stringify(interrupted.args) },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: interrupted.callId,
        content: notice,
      }
    );
    parsed.toolCalls.push({ id: interrupted.callId, name: interrupted.name, args: interrupted.args });
    parsed.toolResults.push({ callId: interrupted.callId, text: notice });
    return true;
  }
  if (!existingResult) {
    const insertAt = Math.max(0, body.messages.length - 1);
    body.messages.splice(insertAt, 0, {
      role: 'tool',
      tool_call_id: interrupted.callId,
      content: notice,
    });
    parsed.toolResults.push({ callId: interrupted.callId, text: notice });
    return true;
  }
  for (const m of body.messages) {
    if (m.role === 'tool' && m.tool_call_id === interrupted.callId) {
      const prev = textOfContent(m.content);
      if (!prev.includes('xioflow kernel recovery')) {
        m.content = prev ? `${prev}\n${notice}` : notice;
      }
    }
  }
  if (!existingResult.text.includes('xioflow kernel recovery')) {
    existingResult.text = `${existingResult.text}\n${notice}`;
  }
  return true;
}

/**
 * Append a stale-context or delta notice into the latest user message/tool result of the request body.
 */
export function injectContextNotice(wire: WireProtocolName, body: any, notice: string): void {
  if (!notice) return;
  if (wire === 'chat-completions' || wire === 'anthropic') {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const last = messages.at(-1);
    if (last && typeof last.content === 'string') {
      last.content = `${last.content}\n\n${notice}`;
    } else if (last && Array.isArray(last.content) && last.content.length > 0) {
      const lastBlock = last.content.at(-1);
      if (typeof lastBlock.text === 'string') lastBlock.text = `${lastBlock.text}\n\n${notice}`;
      else if (typeof lastBlock.content === 'string') lastBlock.content = `${lastBlock.content}\n\n${notice}`;
    }
  } else if (wire === 'responses') {
    const input = Array.isArray(body.input) ? body.input : [];
    const last = input.at(-1);
    if (last && typeof last.output === 'string') {
      last.output = `${last.output}\n\n${notice}`;
    }
  } else if (wire === 'gemini') {
    const contents = Array.isArray(body.contents) ? body.contents : [];
    const last = contents.at(-1);
    const lastPart = last?.parts?.at(-1);
    if (lastPart?.text) {
      lastPart.text = `${lastPart.text}\n\n${notice}`;
    } else if (lastPart?.functionResponse?.response) {
      const prev = geminiResponseText(lastPart.functionResponse.response);
      lastPart.functionResponse.response = { output: `${prev}\n\n${notice}` };
    }
  }
}
