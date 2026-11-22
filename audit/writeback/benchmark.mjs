import fs from 'node:fs';
import path from 'node:path';
import { summarizeMs, systemEnvironmentMetadata, writeBenchmarkJson } from '../../benchmarks/paper/_stats.mjs';
import { toOpenAiTools } from '../../dist/surface/index.js';
import {
  ARMS,
  ATTEMPT_TOOL_SCHEMA,
  findTaggedPids,
  initTempRepo,
  runEpisode,
} from './runtime.mjs';
import { buildScenarios } from './scenarios.mjs';

function parseArgs(argv) {
  const out = {
    trials: 5,
    output: 'audit/writeback/results/deterministic-comparison.json',
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--trials' && argv[i + 1]) {
      out.trials = Math.max(1, Number(argv[++i]));
    } else if (argv[i] === '--output' && argv[i + 1]) {
      out.output = argv[++i];
    }
  }
  return out;
}

function summarizeArmOverall(rows) {
  const n = rows.length;
  const passed = rows.filter((r) => r.passed).length;
  const falseAccepted = rows.filter((r) => r.falseAccepted).length;
  const orphanTotal = rows.reduce((a, r) => a + r.orphanSurvivors, 0);
  const turnsTotal = rows.reduce((a, r) => a + r.turns, 0);
  const retestsTotal = rows.reduce((a, r) => a + r.retests, 0);
  const mean = (fn) => Math.round((rows.reduce((a, r) => a + fn(r), 0) / n) * 100) / 100;
  const wallStats = summarizeMs(rows.map((r) => r.timings.totalWallMs));
  const forkStats = summarizeMs(rows.map((r) => r.timings.forkMs));
  const execStats = summarizeMs(rows.map((r) => r.timings.execMs));
  const wbStats = summarizeMs(rows.map((r) => r.timings.writebackMs));
  const totalWallSum = rows.reduce((a, r) => a + r.timings.totalWallMs, 0);
  const totalForkSum = rows.reduce((a, r) => a + r.timings.forkMs, 0);

  return {
    episodes: n,
    passed,
    passRatePct: Math.round((passed / n) * 1000) / 10,
    falseAcceptances: falseAccepted,
    orphanSurvivorsTotal: orphanTotal,
    avgTurns: mean((r) => r.turns),
    turnsTotal,
    avgRetests: mean((r) => r.retests),
    retestsTotal,
    avgWireBytes: Math.round(mean((r) => r.wireBytes)),
    avgApproxTokens: Math.round(mean((r) => r.approxTokens)),
    wallP50Ms: wallStats.p50Ms,
    wallMeanMs: wallStats.meanMs,
    forkP50Ms: forkStats.p50Ms,
    forkMeanMs: forkStats.meanMs,
    execP50Ms: execStats.p50Ms,
    execMeanMs: execStats.meanMs,
    writebackP50Ms: wbStats.p50Ms,
    writebackMeanMs: wbStats.meanMs,
    forkSharePct: totalWallSum > 0 ? Math.round((totalForkSum / totalWallSum) * 1000) / 10 : 0,
  };
}

function summarizeByScenarioArm(rows) {
  const n = rows.length;
  const passed = rows.filter((r) => r.passed).length;
  const falseAcceptances = rows.filter((r) => r.falseAccepted).length;
  const orphanSurvivorsTotal = rows.reduce((a, r) => a + r.orphanSurvivors, 0);
  const mean = (fn) => Math.round((rows.reduce((a, r) => a + fn(r), 0) / n) * 100) / 100;
  const wallStats = summarizeMs(rows.map((r) => r.timings.totalWallMs));
  const forkStats = summarizeMs(rows.map((r) => r.timings.forkMs));
  const execStats = summarizeMs(rows.map((r) => r.timings.execMs));
  const wbStats = summarizeMs(rows.map((r) => r.timings.writebackMs));
  const retestStats = summarizeMs(rows.map((r) => r.timings.retestMs));
  const totalWallSum = rows.reduce((a, r) => a + r.timings.totalWallMs, 0);
  const totalForkSum = rows.reduce((a, r) => a + r.timings.forkMs, 0);

  return {
    scenarioId: rows[0].scenarioId,
    arm: rows[0].arm,
    trials: n,
    passed,
    falseAcceptances,
    orphanSurvivorsTotal,
    avgTurns: mean((r) => r.turns),
    avgRetests: mean((r) => r.retests),
    avgWireBytes: Math.round(mean((r) => r.wireBytes)),
    avgApproxTokens: Math.round(mean((r) => r.approxTokens)),
    wallP50Ms: wallStats.p50Ms,
    forkP50Ms: forkStats.p50Ms,
    execP50Ms: execStats.p50Ms,
    writebackP50Ms: wbStats.p50Ms,
    retestP50Ms: retestStats.p50Ms,
    forkSharePct: totalWallSum > 0 ? Math.round((totalForkSum / totalWallSum) * 1000) / 10 : 0,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const scenarios = await buildScenarios();
  const runs = [];

  for (let trial = 1; trial <= opts.trials; trial++) {
    for (const scenario of scenarios) {
      for (const arm of ARMS) {
        const { root, wsDir, ctx } = await initTempRepo(
          `xwb-bench-${scenario.id}-${arm}-t${trial}-`,
          (dir) => scenario.seed(dir),
        );
        try {
          const result = await runEpisode({
            arm,
            workspaceDir: wsDir,
            scenario,
            seedCtx: ctx,
          });
          if (!result.peerInjected) {
            throw new Error(`Invariant failure: peerInjected=false on ${scenario.id} (${arm})`);
          }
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

  const attemptSchemaBytes = Buffer.byteLength(JSON.stringify([ATTEMPT_TOOL_SCHEMA]), 'utf8');
  const surfaceSchemaBytes = Buffer.byteLength(JSON.stringify(toOpenAiTools()), 'utf8');

  const overall = {};
  for (const arm of ARMS) {
    overall[arm] = summarizeArmOverall(runs.filter((r) => r.arm === arm));
  }

  const byScenario = [];
  for (const scenario of scenarios) {
    for (const arm of ARMS) {
      byScenario.push(summarizeByScenarioArm(runs.filter((r) => r.scenarioId === scenario.id && r.arm === arm)));
    }
  }

  const payload = {
    benchmark: 'safe-writeback-deterministic-v1',
    env: systemEnvironmentMetadata(),
    config: {
      trialsPerScenarioArm: opts.trials,
      scenarios: scenarios.map((s) => ({ id: s.id, label: s.label })),
      arms: ARMS,
      schemaBytes: {
        attemptToolBytes: attemptSchemaBytes,
        goldenSurface4ToolsBytes: surfaceSchemaBytes,
        reductionPct: Math.round(((surfaceSchemaBytes - attemptSchemaBytes) / surfaceSchemaBytes) * 1000) / 10,
      },
    },
    overall,
    byScenario,
    runs,
  };

  writeBenchmarkJson(opts.output, payload);

  console.log('Schema bytes:', payload.config.schemaBytes);
  console.log('\nOverall Arm Summary:');
  console.table(ARMS.map((arm) => ({ arm, ...overall[arm] })));
  console.log('\nBy Scenario x Arm:');
  console.table(byScenario);
  console.log(`\nSaved JSON report to ${path.resolve(opts.output)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
