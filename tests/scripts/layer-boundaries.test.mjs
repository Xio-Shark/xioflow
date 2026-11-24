import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it('checks TypeScript module edges and grants the CLI and MCP exceptions by file', () => {
  const script = path.resolve(import.meta.dirname, '../../scripts/check-layer-boundaries.mjs');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'xio-layer-boundaries-'));
  const write = (file, source) => {
    const target = path.join(cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  };
  const run = () => spawnSync(process.execPath, [script], { cwd, encoding: 'utf8', timeout: 10_000 });

  try {
    write('tsconfig.build.json', JSON.stringify({ include: ['src/**/*.ts'] }));
    write('src/index.ts', `import 'node:fs';\n// import 'external-package';`);
    write('src/adapters/isa.ts', `export const opcode = 'status';`);
    write('src/cli.ts', `void import(\n  /* legacy */ './adapters/isa.js'\n);`);
    write('src/mcp/server.ts', `import { opcode } from '../adapters/isa.js';`);
    write('src/testing/suite.ts', `export type Fixture = unknown;`);
    const allowed = run();
    expect({ status: allowed.status, stderr: allowed.stderr, error: allowed.error }).toEqual({
      status: 0, stderr: '', error: undefined,
    });

    write('src/index.ts', `
export { opcode } from
  './adapters/isa.js';
type Fixture = import('./testing/suite.js').Fixture;
void import(/* external */ 'external-package');
void import(moduleName);
`);
    write('src/adapters/isa.ts', `export const opcode = 'status';\nimport '../cli.js';`);
    write('src/mcp/tools.ts', `import '../adapters/isa.js';`);
    write('src/experimental/index.ts', 'export {};');
    write('audit/probe.ts', 'export const probe = true;');
    write('benchmarks/probe.ts', 'export type Probe = boolean;');
    write('src-shared/probe.ts', 'export const probe = true;');
    write('src/gateway/research.ts', `import '../../audit/probe.js';
type Probe = import('../../benchmarks/probe.js').Probe;
void require('../../src-shared/probe.js');
`);
    fs.symlinkSync('../../audit/probe.ts', path.join(cwd, 'src/gateway/audit-alias.ts'));

    const denied = run();
    expect(denied.status).toBe(1);
    expect(denied.stderr).toContain('src/experimental/index.ts: no architecture tier assigned');
    expect(denied.stderr).toContain("src/index.ts:2:1: kernel cannot import preview ('./adapters/isa.js')");
    expect(denied.stderr).toContain('kernel cannot import conformance');
    expect(denied.stderr).toContain("external import 'external-package'");
    expect(denied.stderr).toContain('module specifier must be a string literal');
    expect(denied.stderr).toContain('preview cannot import userland');
    expect(denied.stderr).toContain('userland cannot import preview');
    expect(denied.stderr).toContain("src/gateway/research.ts:1:1: '../../audit/probe.js' resolves outside src/ (audit/probe.js)");
    expect(denied.stderr).toContain("'../../benchmarks/probe.js' resolves outside src/ (benchmarks/probe.js)");
    expect(denied.stderr).toContain("'../../src-shared/probe.js' resolves outside src/ (src-shared/probe.js)");
    expect(denied.stderr).toContain('src/gateway/audit-alias.ts: source file resolves outside src/');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
