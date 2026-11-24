import fs from 'node:fs';
import path from 'node:path';

const registryPath = path.resolve('spec/isa-v1/registry.json');
const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
if (!Array.isArray(registry.opcodes) || registry.opcodes.some((entry) => typeof entry?.op !== 'string')) {
  throw new Error('registry.opcodes must contain opcode names');
}
const opcodes = registry.opcodes.map((entry) => entry.op);
if (new Set(opcodes).size !== opcodes.length) throw new Error('registry contains duplicate opcodes');

const header = '/** Generated from spec/isa-v1/registry.json. Do not edit by hand. */\n';
const outputs = {
  'src/capability/opcodes.generated.ts': `${header}export const ISA_V1_OPCODES = ${JSON.stringify(opcodes, null, 2)} as const;\n\nexport type Opcode = typeof ISA_V1_OPCODES[number];\n`,
  'src/isa/opcodes.generated.ts': `${header}export { ISA_V1_OPCODES, type Opcode } from '../capability/opcodes.generated.js';\n`,
};
for (const [outputPath, source] of Object.entries(outputs)) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, source);
}
console.log(`ISA opcode types generated: ${opcodes.length} opcodes`);
