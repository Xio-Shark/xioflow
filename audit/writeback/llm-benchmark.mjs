import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { callChatCompletions, scrubCredential } from '../paper/_ollama.mjs';
import { summarizeMs, systemEnvironmentMetadata, writeBenchmarkJson } from '../../benchmarks/paper/_stats.mjs';
import {
  ARMS,
  ATTEMPT_TOOL_SCHEMA,
  WRITEBACK_SYSTEM_PROMPT,
  findTaggedPids,
  initTempRepo,
  runEpisode,
} from './runtime.mjs';
import { buildScenarios } from './scenarios.mjs';

export { scrubCredential };

export class BudgetExceededError extends Error {
  constructor(usedRequests, maxRequests) {
    super(`LLM request budget exceeded: used=${usedRequests}, maxRequests=${maxRequests}`);
    this.name = 'BudgetExceededError';
    this.usedRequests = usedRequests;
    this.maxRequests = maxRequests;
  }
}

export function resolveLlmConfig(env = process.env, { mock = false } = {}) {
  if (mock) {
    return {
      mock: true,
      apiBase: 'mock://deterministic-tool-calls',
      apiKey: 'mock-key',
      model: 'mock-openai-tool-agent',
    };
  }
  const apiBase = (env.XWB_API_BASE || env.OLLAMA_API_BASE || env.OPENAI_BASE_URL || '').replace(/\/+$/, '');
  const apiKey = env.XWB_API_KEY || env.OLLAMA_API_KEY || env.OPENAI_API_KEY || '';
  const model = env.XWB_MODEL || env.OLLAMA_MODEL || env.OPENAI_MODEL || '';
  const missing = [];
  if (!apiBase) missing.push('XWB_API_BASE | OLLAMA_API_BASE | OPENAI_BASE_URL');
  if (!apiKey) missing.push('XWB_API_KEY | OLLAMA_API_KEY | OPENAI_API_KEY');
  if (!model) missing.push('XWB_MODEL | OLLAMA_MODEL | OPENAI_MODEL');
  if (missing.length > 0) {
    throw new Error(`Missing required LLM configuration env vars: ${missing.join(', ')}. Pass --mock for 0-network dry validation.`);
  }
  return { mock: false, apiBase, apiKey, model };
}

async function callMockToolModel({ scenario, turn, trap, wsPreview, runTag, seedCtx }) {
  const step = scenario.agentStep({ turn, trap, wsPreview, runTag, seedCtx });
  if (!step) {
    return {
      toolCalls: [],
      usage: { promptTokens: 120, completionTokens: 16, totalTokens: 136 },
      content: 'Task completed or stopped.',
    };
  }
  const args = {
    script: step.script,
    ...(step.service ? { service: step.service } : {}),
    accept: step.accept,
    ...(step.timeoutMs ? { timeoutMs: step.timeoutMs } : {}),
  };
  return {
    toolCalls: [{ id: `mock_call_t${turn}`, name: 'attempt', args }],
    usage: {
      promptTokens: 280 + (turn - 1) * 140,
      completionTokens: Math.max(24, Math.ceil(JSON.stringify(args).length / 4)),
      totalTokens: 280 + (turn - 1) * 140 + Math.max(24, Math.ceil(JSON.stringify(args).length / 4)),
    },
    content: null,
  };
}

export function createLlmDecideStep({
  config,
  budgetState,
  maxRequests,
  temperature = 0,
  maxTokens = 1024,
  chatFn = callChatCompletions,
}) {
  return async ({ turn, trap, wsPreview, runTag, seedCtx, history, scenario, recordUsage }) => {
    if (budgetState.requests >= maxRequests) {
      throw new BudgetExceededError(budgetState.requests, maxRequests);
    }
    budgetState.requests += 1;

    const messages = [{ role: 'system', content: WRITEBACK_SYSTEM_PROMPT }, ...history];
    let resp;
    try {
      if (config.mock) {
        resp = await callMockToolModel({ scenario, turn, trap, wsPreview, runTag, seedCtx, messages });
      } else {
        resp = await chatFn({
          baseUrl: config.apiBase,
          apiKey: config.apiKey,
          model: config.model,
          messages,
          tools: [ATTEMPT_TOOL_SCHEMA],
          temperature,
          maxTokens,
        });
      }
    } catch (err) {
      const safeMsg = scrubCredential(err?.message ?? String(err), config.apiKey);
      const wrapped = new Error(safeMsg);
      wrapped.name = err?.name ?? 'LlmCallError';
      throw wrapped;
    }

    if (resp.usage) {
      recordUsage?.(resp.usage);
    }

    const tc = (resp.toolCalls ?? []).find((c) => c.name === 'attempt' && !c.args?.__parseError);
    if (!tc) {
      return null;
    }
    const { script, service, accept, timeoutMs } = tc.args ?? {};
    if (typeof script !== 'string' || typeof accept !== 'string') {
      return null;
    }
    return {
      script,
      ...(typeof service === 'string' && service.trim() ? { service } : {}),
      accept,
      ...(typeof timeoutMs === 'number' && timeoutMs > 0 ? { timeoutMs } : {}),
      _toolCallId: tc.id,
      _assistantText: resp.content || null,
    };
  };
}

function parseArgs(argv) {
  const out = {
    mock: false,
    arms: ['inplace-shell', 'git-worktree-retest-all', 'xio-writeback'],
    scenarios: null,
    trials: 1,
    maxTurns: 4,
    maxRequests: 60,
    output: 'audit/writeback/results/llm-comparison.json',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mock') out.mock = true;
    else if (a === '--arms' && argv[i + 1]) out.arms = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--scenarios' && argv[i + 1]) out.scenarios = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--trials' && argv[i + 1]) out.trials = Math.max(1, Number(argv[++i]));
    else if (a === '--max-turns' && argv[i + 1]) out.maxTurns = Math.max(1, Number(argv[++i]));
    else if (a === '--max-requests' && argv[i + 1]) out.maxRequests = Math.max(1, Number(argv[++i]));
    else if (a === '--output' && argv[i + 1]) out.output = argv[++i];
  }
  return out;
}

function summarizeArm(rows) {
  const n = rows.length || 1;
  const passed = rows.filter((r) => r.passed).length;
  const falseAccepted = rows.filter((r) => r.falseAccepted).length;
  const orphanSurvivorsTotal = rows.reduce((a, r) => a + r.orphanSurvivors, 0);
  const promptTokensTotal = rows.reduce((a, r) => a + (r.usage?.promptTokens ?? 0), 0);
  const completionTokensTotal = rows.reduce((a, r) => a + (r.usage?.completionTokens ?? 0), 0);
  const totalTokensTotal = rows.reduce((a, r) => a + (r.usage?.totalTokens ?? 0), 0);
  const wallStats = summarizeMs(rows.map((r) => r.timings.totalWallMs));
  return {
    episodes: rows.length,
    passed,
    passRatePct: Math.round((passed / n) * 1000) / 10,
    falseAcceptances: falseAccepted,
    orphanSurvivorsTotal,
    avgTurns: Math.round((rows.reduce((a, r) => a + r.turns, 0) / n) * 100) / 100,
    avgRetests: Math.round((rows.reduce((a, r) => a + r.retests, 0) / n) * 100) / 100,
    promptTokensTotal,
    completionTokensTotal,
    totalTokensTotal,
    avgTotalTokens: Math.round(totalTokensTotal / n),
    wallP50Ms: wallStats.p50Ms,
    wallMeanMs: wallStats.meanMs,
  };
}

export async function runLlmPairedSuite(options = {}) {
  const opts = {
    mock: false,
    arms: ['inplace-shell', 'git-worktree-retest-all', 'xio-writeback'],
    scenarioIds: null,
    trials: 1,
    maxTurns: 4,
    maxRequests: 60,
    env: process.env,
    chatFn: callChatCompletions,
    ...options,
  };

  for (const arm of opts.arms) {
    if (!ARMS.includes(arm)) {
      throw new Error(`Unsupported arm "${arm}". Valid arms: ${ARMS.join(', ')}`);
    }
  }

  const config = resolveLlmConfig(opts.env, { mock: opts.mock });
  const allScenarios = await buildScenarios();
  const selectedScenarios = opts.scenarioIds
    ? allScenarios.filter((s) => opts.scenarioIds.includes(s.id))
    : allScenarios;
  if (selectedScenarios.length === 0) {
    throw new Error('No matching scenarios selected for paired LLM benchmark.');
  }

  const budgetState = { requests: 0 };
  const decideStep = createLlmDecideStep({
    config,
    budgetState,
    maxRequests: opts.maxRequests,
    chatFn: opts.chatFn,
  });

  const runs = [];
  for (let trial = 1; trial <= opts.trials; trial++) {
    for (const scenario of selectedScenarios) {
      for (const arm of opts.arms) {
        const { root, wsDir, ctx } = await initTempRepo(
          `xwb-llm-${scenario.id}-${arm}-t${trial}-`,
          (dir) => scenario.seed(dir),
        );
        try {
          const result = await runEpisode({
            arm,
            workspaceDir: wsDir,
            scenario,
            seedCtx: ctx,
            maxTurns: opts.maxTurns,
            decideStep,
          });
          const residual = findTaggedPids(result.runTag);
          if (residual.length > 0) {
            throw new Error(`Cleanup failure: residual PIDs ${residual.join(',')} for ${result.runTag}`);
          }
          runs.push({ trial, ...result });
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    }
  }

  const overall = {};
  for (const arm of opts.arms) {
    overall[arm] = summarizeArm(runs.filter((r) => r.arm === arm));
  }

  return {
    benchmark: 'safe-writeback-llm-paired-v1',
    mode: config.mock ? 'mock' : 'live',
    model: config.model,
    env: systemEnvironmentMetadata(),
    budget: {
      maxRequests: opts.maxRequests,
      usedRequests: budgetState.requests,
    },
    config: {
      trials: opts.trials,
      maxTurns: opts.maxTurns,
      arms: opts.arms,
      scenarios: selectedScenarios.map((s) => s.id),
      schemaBytes: Buffer.byteLength(JSON.stringify([ATTEMPT_TOOL_SCHEMA]), 'utf8'),
    },
    overall,
    runs,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  runLlmPairedSuite({
    mock: opts.mock,
    arms: opts.arms,
    scenarioIds: opts.scenarios,
    trials: opts.trials,
    maxTurns: opts.maxTurns,
    maxRequests: opts.maxRequests,
  })
    .then((payload) => {
      if (opts.output) {
        writeBenchmarkJson(opts.output, payload);
      }
      console.log(`Mode: ${payload.mode}, Model: ${payload.model}, Requests: ${payload.budget.usedRequests}/${payload.budget.maxRequests}`);
      console.table(payload.config.arms.map((arm) => ({ arm, ...payload.overall[arm] })));
      if (opts.output) {
        console.log(`Saved JSON report to ${path.resolve(opts.output)}`);
      }
    })
    .catch((err) => {
      console.error(err?.message ?? err);
      process.exit(1);
    });
}
