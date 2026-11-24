import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SyntaxKind } from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';

const srcRoot = path.resolve('src');
const realSrcRoot = fs.realpathSync(srcRoot);
const configFile = path.resolve('tsconfig.build.json');
const tiers = {
  kernel: {
    roots: ['index.ts', 'domain.ts', 'types.ts', 'artifacts.ts', 'quick-run.ts'],
    directories: [
      'domain', 'store', 'driver', 'confinement', 'snapshot', 'workspace', 'supervisor',
      'recovery', 'capability', 'ipc', 'arbiter', 'kernel', 'fault', 'config',
    ],
    imports: ['kernel'],
  },
  userland: {
    roots: ['cli.ts'],
    directories: ['gateway', 'wrap', 'surface', 'mcp', 'otel'],
    imports: ['kernel', 'userland'],
  },
  preview: { roots: [], directories: ['isa', 'adapters'], imports: ['kernel', 'preview'] },
  conformance: {
    roots: [], directories: ['testing'], imports: ['kernel', 'userland', 'preview', 'conformance'],
  },
};

// Legacy CLI and MCP execute entry points delegate to the frozen ISA adapter.
// Keep the exceptions at the file-to-file level so new preview imports are reviewed.
const compatibilityImports = new Map([
  ['cli.ts', 'adapters/isa.ts'],
  ['mcp/server.ts', 'adapters/isa.ts'],
]);

const files = fs.readdirSync(srcRoot, { withFileTypes: true, recursive: true })
  .filter((entry) => !entry.isDirectory() && /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(entry.name))
  .map((entry) => path.join(entry.parentPath, entry.name))
  .sort();
const violations = [];
const tierByFile = new Map();
for (const file of files) {
  const realFile = fs.realpathSync(file);
  if (isOutside(realSrcRoot, realFile)) {
    violations.push(`${path.relative(process.cwd(), file)}: source file resolves outside src/ (${path.relative(realSrcRoot, realFile)})`);
    continue;
  }
  const [rootEntry, ...subPath] = path.relative(srcRoot, file).split(path.sep);
  const tier = Object.keys(tiers).find((name) => {
    const entries = subPath.length === 0 ? tiers[name].roots : tiers[name].directories;
    return entries.includes(rootEntry);
  });
  if (tier) tierByFile.set(file, tier);
  else violations.push(`${path.relative(process.cwd(), file)}: no architecture tier assigned`);
}

function isOutside(root, file) {
  const relative = path.relative(root, file);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function checkImport(source, sourceFile, node, specifierNode) {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  const location = `${path.relative(process.cwd(), sourceFile)}:${line + 1}:${character + 1}`;
  if (specifierNode?.kind !== SyntaxKind.StringLiteral && specifierNode?.kind !== SyntaxKind.NoSubstitutionTemplateLiteral) {
    violations.push(`${location}: module specifier must be a string literal to check its architecture tier`);
    return;
  }

  const specifier = specifierNode.text;
  if (specifier.startsWith('node:')) return;
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    violations.push(`${location}: external import '${specifier}' (use a relative path or a node: built-in)`);
    return;
  }

  // Source imports use .js for the emitted module. Resolve as a file URL so a
  // query, fragment, or encoded path component follows ESM resolution rules.
  const resolved = fileURLToPath(new URL(specifier, pathToFileURL(sourceFile)));
  if (isOutside(srcRoot, resolved)) {
    violations.push(`${location}: '${specifier}' resolves outside src/ (${path.relative(process.cwd(), resolved)})`);
    return;
  }

  const target = [resolved, resolved.replace(/\.js$/u, '.ts'), resolved.replace(/\.js$/u, '.d.ts')]
    .find((candidate) => tierByFile.has(candidate));
  if (!target) {
    violations.push(`${location}: '${specifier}' does not resolve to a classified TypeScript file under src/`);
    return;
  }

  const from = tierByFile.get(sourceFile);
  const to = tierByFile.get(target);
  if (tiers[from].imports.includes(to)) return;
  const sourcePath = path.relative(srcRoot, sourceFile).split(path.sep).join('/');
  const targetPath = path.relative(srcRoot, target).split(path.sep).join('/');
  if (from === 'userland' && to === 'preview' && compatibilityImports.get(sourcePath) === targetPath) return;
  violations.push(`${location}: ${from} cannot import ${to} ('${specifier}')`);
}

const api = new API();
try {
  const snapshot = api.updateSnapshot({ openProjects: [configFile] });
  try {
    const project = snapshot.getProject(configFile);
    if (!project) throw new Error(`Cannot load TypeScript project ${configFile}`);
    for (const file of tierByFile.keys()) {
      const source = project.program.getSourceFile(file);
      if (!source) {
        violations.push(`${path.relative(process.cwd(), file)}: missing from tsconfig.build.json`);
        continue;
      }
      function visit(node) {
        if (node.kind === SyntaxKind.ImportDeclaration || (node.kind === SyntaxKind.ExportDeclaration && node.moduleSpecifier)) {
          checkImport(source, file, node, node.moduleSpecifier);
        } else if (node.kind === SyntaxKind.ExternalModuleReference) {
          checkImport(source, file, node, node.expression);
        } else if (node.kind === SyntaxKind.ImportType) {
          checkImport(source, file, node, node.argument.literal);
        } else if (node.kind === SyntaxKind.CallExpression && (
          node.expression.kind === SyntaxKind.ImportKeyword ||
          (node.expression.kind === SyntaxKind.Identifier && node.expression.text === 'require')
        )) {
          checkImport(source, file, node, node.arguments[0]);
        }
        node.forEachChild(visit);
      }
      visit(source);
    }
  } finally {
    snapshot.dispose();
  }
} finally {
  api.close();
}

if (violations.length > 0) {
  console.error(`Layer boundaries check: FAIL (${violations.length} violations)\n${violations.join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`Layer boundaries check: PASS (${files.length} source files)`);
}
