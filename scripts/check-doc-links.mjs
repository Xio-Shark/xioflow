/**
 * Markdown link guard for core repository documentation.
 *
 * Checks relative links and links to files or directories on this repository's
 * GitHub main branch against the current checkout.
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

const DOC_FILES = [
  'README.md',
  'README.zh-CN.md',
  'CHANGELOG.md',
  'docs/GUIDE.md',
  'docs/GUIDE.zh-CN.md',
  'docs/ARCHITECTURE.md',
  'docs/ARCHITECTURE.en.md',
  'docs/ROADMAP.md',
  'spec/current-contract.md',
  'spec/api-surface-v1.md',
  'spec/kernel-abi-v1.md',
  'spec/agent-runtime.md',
  'audit/README.md',
  'examples/README.md',
];

const EXTERNAL_PREFIXES = ['http://', 'https://', 'mailto:', 'tel:', 'data:'];
const REPOSITORY_FILE_URL = /^https:\/\/github\.com\/Xio-Shark\/xioflow\/(?:blob|tree)\/main\/(.+)$/;

function stripCodeFences(markdown) {
  const lines = markdown.split('\n');
  const kept = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      kept.push('');
      continue;
    }
    kept.push(inFence ? '' : line);
  }
  return kept.join('\n');
}

function collectBrokenLinks(relDocPath) {
  const absDocPath = path.join(root, relDocPath);
  const raw = fs.readFileSync(absDocPath, 'utf8');
  const cleaned = stripCodeFences(raw);
  const broken = [];

  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const lines = cleaned.split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // Strip inline code spans so literal examples like `[foo](bar)` in backticks are ignored.
    const withoutInlineCode = line.replace(/`[^`]*`/g, '');
    let match;
    while ((match = linkRe.exec(withoutInlineCode)) !== null) {
      const target = match[1].trim();
      if (!target || target.startsWith('#')) continue;
      const repositoryTarget = REPOSITORY_FILE_URL.exec(target)?.[1];
      if (!repositoryTarget && EXTERNAL_PREFIXES.some((prefix) => target.startsWith(prefix))) continue;

      const pathPart = (repositoryTarget ?? target).split('#')[0].split('?')[0];
      if (!pathPart) continue;

      const base = repositoryTarget ? root : path.dirname(absDocPath);
      const resolved = path.resolve(base, decodeURIComponent(pathPart));
      if (!fs.existsSync(resolved)) {
        broken.push({ doc: relDocPath, line: i + 1, target });
      }
    }
  }
  return broken;
}

const allBroken = [];
for (const doc of DOC_FILES) {
  const abs = path.join(root, doc);
  if (!fs.existsSync(abs)) {
    allBroken.push({ doc, line: 0, target: '(doc missing)' });
    continue;
  }
  allBroken.push(...collectBrokenLinks(doc));
}

if (allBroken.length === 0) {
  console.log(`doc-links: all local links valid across ${DOC_FILES.length} core docs`);
  process.exit(0);
}

console.error(`doc-links: found ${allBroken.length} broken local link(s):`);
for (const item of allBroken) {
  console.error(`  ${item.doc}:${item.line} -> ${item.target}`);
}
process.exit(1);
