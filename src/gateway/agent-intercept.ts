import fs from 'node:fs';
import path from 'node:path';
import { createConfigOverlay, ConfigOverlay } from '../config/overlay.js';
import type { WireProtocolName, WireProxyOptions } from './wire-types.js';

export const SHELL_READ_TRACK_SKIP = ['node_modules', '.venv', 'venv', 'vendor', '.next', 'dist'];

/**
 * Inspect and rewrite CLI args & config files for black-box agents (claude, codex, gemini, opencode, qwen, xio)
 * so their LLM traffic transparently routes through wireProxy.baseUrl.
 */
export function interceptAgentUpstream(params: {
  args: string[];
  env: Record<string, string | undefined>;
  proxyBaseUrl: string;
  explicitUpstream?: WireProxyOptions['upstreamUrl'];
}): {
  rewrittenArgs: string[];
  rewrittenEnv: Record<string, string | undefined>;
  upstreamMap: Partial<Record<WireProtocolName | 'default', string>>;
  restoreConfigs: () => void;
} {
  const { args, env, proxyBaseUrl, explicitUpstream } = params;
  const rewrittenArgs = [...args];
  const rewrittenEnv: Record<string, string | undefined> = { ...env };
  const upstreamMap: Partial<Record<WireProtocolName | 'default', string>> =
    typeof explicitUpstream === 'string'
      ? { default: explicitUpstream }
      : explicitUpstream
        ? { ...explicitUpstream }
        : {};
  const overlays: ConfigOverlay[] = [];

  const overlayConfig = (file: string, content: string): string => {
    const overlay = createConfigOverlay(file, content);
    overlays.push(overlay);
    return overlay.overlayPath;
  };

  const cleanupOverlays = (): void => {
    const errors: unknown[] = [];
    while (overlays.length > 0) {
      const overlay = overlays.pop()!;
      try {
        overlay.cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Config overlay cleanup failed');
  };

  const normalizeUpstream = (rawUrl: string): string => {
    return rawUrl.replace(/\/+$/, '');
  };

  if (rewrittenEnv.ANTHROPIC_BASE_URL) {
    upstreamMap.anthropic ??= normalizeUpstream(rewrittenEnv.ANTHROPIC_BASE_URL);
    upstreamMap.default ??= upstreamMap.anthropic;
  }
  if (rewrittenEnv.OPENAI_BASE_URL) {
    const base = normalizeUpstream(rewrittenEnv.OPENAI_BASE_URL).replace(/\/v1$/, '');
    upstreamMap['chat-completions'] ??= base;
    upstreamMap.responses ??= base;
    upstreamMap.default ??= base;
  }
  if (rewrittenEnv.GOOGLE_GEMINI_BASE_URL) {
    upstreamMap.gemini ??= normalizeUpstream(rewrittenEnv.GOOGLE_GEMINI_BASE_URL);
    upstreamMap.default ??= upstreamMap.gemini;
  }

  // Inspect CLI args for inline base_url (e.g. codex -c 'model_providers.mock={ ... base_url = "http://..." }')
  for (let i = 0; i < rewrittenArgs.length; i++) {
    const arg = rewrittenArgs[i];
    const match = /base_url\s*=\s*"(https?:\/\/[^"]+)"/.exec(arg);
    if (match) {
      const extracted = normalizeUpstream(match[1]).replace(/\/v1$/, '');
      upstreamMap.responses ??= extracted;
      upstreamMap['chat-completions'] ??= extracted;
      upstreamMap.default ??= extracted;
      rewrittenArgs[i] = arg.replace(match[1], `${proxyBaseUrl}/v1`);
    }
  }

  try {
    // Inspect OPENCODE_CONFIG JSON file if present
    if (rewrittenEnv.OPENCODE_CONFIG && fs.existsSync(rewrittenEnv.OPENCODE_CONFIG)) {
      const file = rewrittenEnv.OPENCODE_CONFIG;
      const content = fs.readFileSync(file, 'utf8');
      const match = /"baseURL"\s*:\s*"(https?:\/\/[^"]+)"/.exec(content);
      if (match) {
        const extracted = normalizeUpstream(match[1]).replace(/\/v1$/, '');
        upstreamMap['chat-completions'] ??= extracted;
        upstreamMap.default ??= extracted;
        rewrittenEnv.OPENCODE_CONFIG = overlayConfig(file, content.replace(match[1], `${proxyBaseUrl}/v1`));
      }
    }

    // Inspect XIO_CONFIG TOML/JSON file if present
    if (rewrittenEnv.XIO_CONFIG && fs.existsSync(rewrittenEnv.XIO_CONFIG)) {
      const file = rewrittenEnv.XIO_CONFIG;
      const content = fs.readFileSync(file, 'utf8');
      const match = /(?:base_url\s*=\s*|"base(?:Url|_url|URL)"\s*:\s*)"(https?:\/\/[^"]+)"/.exec(content);
      if (match) {
        const extracted = normalizeUpstream(match[1]).replace(/\/v1$/, '');
        upstreamMap['chat-completions'] ??= extracted;
        upstreamMap.default ??= extracted;
        rewrittenEnv.XIO_CONFIG = overlayConfig(file, content.replace(match[1], `${proxyBaseUrl}/v1`));
      }
    }
  } catch (error) {
    try {
      cleanupOverlays();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Config interception and overlay cleanup failed');
    }
    throw error;
  }

  // Default real provider endpoints if none were overridden
  upstreamMap.anthropic ??= upstreamMap.default ?? 'https://api.anthropic.com';
  upstreamMap['chat-completions'] ??= upstreamMap.default ?? 'https://api.openai.com';
  upstreamMap.responses ??= upstreamMap.default ?? 'https://api.openai.com';
  upstreamMap.gemini ??= upstreamMap.default ?? 'https://generativelanguage.googleapis.com';

  rewrittenEnv.ANTHROPIC_BASE_URL = proxyBaseUrl;
  rewrittenEnv.OPENAI_BASE_URL = `${proxyBaseUrl}/v1`;
  rewrittenEnv.GOOGLE_GEMINI_BASE_URL = proxyBaseUrl;
  rewrittenEnv.XIO_GATEWAY_URL = proxyBaseUrl;

  return {
    rewrittenArgs,
    rewrittenEnv,
    upstreamMap,
    restoreConfigs() {
      cleanupOverlays();
    },
  };
}

export function parseSyscallTraceFile(
  traceFile: string,
  workspaceRoot: string
): { readSet: string[]; writeSet: string[]; deleteSet: string[]; deniedSet: string[] } {
  const reads = new Set<string>();
  const writes = new Set<string>();
  const deletes = new Set<string>();
  const denied = new Set<string>();
  if (!fs.existsSync(traceFile)) {
    return { readSet: [], writeSet: [], deleteSet: [], deniedSet: [] };
  }
  let raw = '';
  try {
    raw = fs.readFileSync(traceFile, 'utf8');
    fs.writeFileSync(traceFile, '');
  } catch {
    return { readSet: [], writeSet: [], deleteSet: [], deniedSet: [] };
  }
  if (!raw) {
    return { readSet: [], writeSet: [], deleteSet: [], deniedSet: [] };
  }
  const absRoot = path.resolve(workspaceRoot);
  let realRoot = absRoot;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {}

  const isIgnoredSegment = (rel: string): boolean => {
    const first = rel.split('/')[0] ?? '';
    return (
      !rel ||
      rel === '.' ||
      first === '.git' ||
      first === '.xioflow-kernel' ||
      first === '.xioflow' ||
      first === 'node_modules' ||
      first === '.venv' ||
      first === 'venv'
    );
  };

  for (const line of raw.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 1) continue;
    const op = line.slice(0, tab);
    const rawPath = line.slice(tab + 1).trim();
    if (!rawPath) continue;
    const resolved = path.resolve(rawPath);
    let rel = path.relative(absRoot, resolved);
    if (rel.startsWith('..') && realRoot !== absRoot) {
      const relReal = path.relative(realRoot, resolved);
      if (!relReal.startsWith('..')) rel = relReal;
    }
    const inWorkspace = !rel.startsWith('..') && !path.isAbsolute(rel);
    if (inWorkspace) {
      if (isIgnoredSegment(rel)) continue;
      if (op === 'R') {
        try {
          if (fs.statSync(path.join(absRoot, rel)).isDirectory()) continue;
        } catch {}
        reads.add(rel);
      } else if (op === 'W') {
        writes.add(rel);
        deletes.delete(rel);
      } else if (op === 'D') {
        deletes.add(rel);
        writes.delete(rel);
      } else if (op === 'E') {
        denied.add(rel);
      }
    } else if (op === 'E') {
      denied.add(resolved);
    }
  }
  return {
    readSet: [...reads].sort(),
    writeSet: [...writes].sort(),
    deleteSet: [...deletes].sort(),
    deniedSet: [...denied].sort(),
  };
}
