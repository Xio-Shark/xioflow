import type { EventEmitter } from 'node:events';
import type { ExecutionDomain } from '../domain.js';

export type WireProtocolName = 'chat-completions' | 'responses' | 'gemini' | 'anthropic';

export interface ToolSpec {
  name: string;
  properties: Record<string, any>;
}

export interface ShellToolInfo {
  name: string;
  commandParam: string;
  timeoutParam?: string;
  params: string[];
}

export interface ParsedToolCall {
  id: string;
  name: string;
  args?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface ParsedToolResult {
  callId: string;
  text: string;
  isError?: boolean;
}

export interface ParsedWireRequest {
  wire: WireProtocolName;
  main: boolean;
  model: string;
  tools: ToolSpec[];
  shellTool?: ShellToolInfo;
  conversation: unknown[];
  toolCalls: ParsedToolCall[];
  toolResults: ParsedToolResult[];
  stream: boolean;
}

export interface ParsedWireResponse {
  text: string;
  toolCalls: ParsedToolCall[];
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
}

export interface WireStreamWriter {
  text(chunk: string): void;
  toolCall(call: { id: string; name: string; args: Record<string, unknown> }): void;
  end(): void;
}

export interface ShellExecRequest {
  command: string;
  shell: string;
  cwd: string;
  env: Record<string, string | undefined>;
}

export interface ShellExecResponse {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  residualProcessesReaped?: boolean;
  readSet?: string[];
  writeSet?: string[];
  deleteSet?: string[];
  deniedSet?: string[];
  opId?: string;
}

export interface RecordedToolExecution {
  opId: string;
  callId?: string;
  command: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  readSet: string[];
  writeSet?: string[];
  deleteSet?: string[];
  deniedSet?: string[];
}

export interface RecordedGatewayTurn {
  turnIndex: number;
  wire: WireProtocolName;
  model: string;
  requestPath: string;
  requestBody: any;
  parsedRequest: ParsedWireRequest;
  responseStatus: number;
  responseHeaders: Record<string, string>;
  rawResponseBody: string;
  parsedResponse: ParsedWireResponse;
  cacheStatus: 'HIT-304' | 'MISS';
  etag?: string;
  cutoffUsed?: boolean;
  journalSeq?: number;
  snapshotId?: string;
  snapshotJournalSeq?: number;
  treeFingerprint?: string;
  opIds: string[];
  readFiles: string[];
  writeFiles?: string[];
  deletedFiles?: string[];
  deniedFiles?: string[];
  toolExecutions?: RecordedToolExecution[];
  promptsRedacted?: boolean;
  timestamp: string;
}

export interface Http304LookupResult {
  hit: boolean;
  etag: string;
  cutoffUsed?: boolean;
  cachedTurn?: RecordedGatewayTurn;
  deltaNotice?: string;
  staleNotice?: string;
}

export interface Http304CacheAdapter {
  lookup(params: {
    turnIndex: number;
    parsed: ParsedWireRequest;
    body: any;
    workspaceRoot: string;
  }): Promise<Http304LookupResult>;
  recordTurn(turn: RecordedGatewayTurn, workspaceRoot: string): Promise<{ etag: string }>;
  recordToolExecution?(params: {
    turnIndex: number;
    callId?: string;
    command: string;
    readFiles: string[];
    writeFiles: string[];
    output: string;
  }): void;
}

export interface InterruptedToolRecord {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  wire: WireProtocolName;
  turnIndex: number;
  startedAt: string;
  reapedByWatchdog?: boolean;
}

export interface WireProxyOptions {
  domain?: ExecutionDomain;
  domainPath?: string;
  domainId?: string;
  runId?: string;
  workspaceRoot?: string;
  upstreamUrl?: string | Partial<Record<WireProtocolName | 'default', string>>;
  tape?: {
    schema_version?: string;
    name: string;
    turns: Array<{ steps: any[] }>;
  };
  transcriptPath?: string;
  /** Persist raw user/system/assistant prompt text on disk (default: false — hashes/digests only). */
  persistRawPrompts?: boolean;
  http304Cache?: Http304CacheAdapter;
  captureTurnSnapshot?: (turnIndex: number) => Promise<
    | {
        snapshotId: string;
        treeFingerprint: string;
        journalSeq?: number;
      }
    | undefined
  >;
  onTurnCompleted?: (turn: RecordedGatewayTurn) => Promise<void> | void;
  onBeforeMainRequest?: () => Promise<void> | void;
  onShellExec?: (req: ShellExecRequest, activeToolCall?: ParsedToolCall) => Promise<ShellExecResponse>;
  getKernelStatus?: () => Record<string, unknown>;
}

export interface WireProxyHandle {
  port: number;
  baseUrl: string;
  events: EventEmitter;
  state: {
    requests: number;
    mainRequests: number;
    upstreamRequests: number;
    cacheHits304: number;
    cursor: number;
    tapeExhausted: boolean;
    adapterNeeded: boolean;
    shellTool?: ShellToolInfo;
    turns: RecordedGatewayTurn[];
  };
  getActiveToolCall(): ParsedToolCall | undefined;
  clearActiveToolCall(callId?: string): void;
  release(barrierId: string): void;
  close(): Promise<void>;
}
