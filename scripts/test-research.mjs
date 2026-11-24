import fs from 'node:fs';
import path from 'node:path';
import { runTestProcess } from './run-test-process.mjs';

const root = path.resolve(import.meta.dirname, '..');
const interactionDir = 'audit/interaction';
const interactionTests = [
  'action-suite.test.mjs',
  'model-budget.test.mjs',
  'observation.test.mjs',
  'process-suite.test.mjs',
  'research-budget.test.mjs',
  'task-suite.test.mjs',
  'view-watch.test.mjs',
];
const actual = fs.readdirSync(path.join(root, interactionDir))
  .filter((file) => file.endsWith('.test.mjs'))
  .sort();
if (JSON.stringify(actual) !== JSON.stringify(interactionTests)) {
  throw new Error(
    `Native research test inventory changed; update scripts/test-research.mjs explicitly\n` +
    `Expected: ${interactionTests.join(', ')}\nFound: ${actual.join(', ')}`,
  );
}

const suites = [
  ...interactionTests.map((file) => `${interactionDir}/${file}`),
  'audit/writeback/writeback.test.mjs',
];
for (const file of [...suites, 'spec/isa-v1/registry.json']) {
  if (!fs.statSync(path.join(root, file)).isFile()) throw new Error(`Required research input is not a file: ${file}`);
}

process.exitCode = await runTestProcess('Node research tests (local fixtures only)', [
  '--test', '--test-concurrency=1', ...suites,
]);
