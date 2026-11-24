import fs from 'node:fs';
import path from 'node:path';
import { runTestProcess } from './run-test-process.mjs';

const root = path.resolve(import.meta.dirname, '..');
const vitest = path.join(root, 'node_modules/vitest/vitest.mjs');
for (const file of [vitest, path.join(root, 'spec/isa-v1/registry.json')]) {
  if (!fs.statSync(file).isFile()) throw new Error(`Required test input is not a file: ${file}`);
}

const args = process.argv.slice(2);
// pnpm may preserve an explicit separator.
if (args[0] === '--') args.shift();

process.exitCode = await runTestProcess('Vitest', [vitest, 'run', ...args]);
