import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkLocalDocLinks } from './doc-links.mjs';

const root = process.cwd();
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const failures = [];

const linkedDocs = ['CLAUDE.md', 'specs/ARCHITECTURE.md', 'specs/DESIGN.md'];
for (const directory of ['specs/tech_docs', 'specs/design', 'specs/guides']) {
  for (const entry of readdirSync(resolve(root, directory), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.md')) linkedDocs.push(join(directory, entry.name));
  }
}
// Local Skills are ignored and may be absent in CI or a fresh checkout.
if (existsSync(resolve(root, '.claude/skills'))) {
  for (const entry of readdirSync(resolve(root, '.claude/skills'), { withFileTypes: true })) {
    const path = join('.claude/skills', entry.name, 'SKILL.md');
    if (entry.isDirectory() && existsSync(resolve(root, path))) linkedDocs.push(path);
  }
}
for (const path of linkedDocs) failures.push(...checkLocalDocLinks(root, path, read(path)));

const claude = read('CLAUDE.md');
const lineCount = claude.split('\n').length;
const byteCount = Buffer.byteLength(claude);

// CLAUDE.md is injected into every turn. Keep enough headroom for genuine
// cross-cutting knowledge without allowing a module catalog to regrow there.
if (lineCount > 180 || byteCount > 16_000) {
  failures.push(
    `CLAUDE.md exceeds the always-on context budget (${lineCount}/180 lines, ${byteCount}/16000 bytes). ` +
      'Move task-specific rules to the owning tech doc or an executable guard.',
  );
}

for (const heading of [
  '状态归属与职责边界',
  '通信分为控制面和大载荷数据面',
  'Runtime 分流只有一个入口',
  '按任务加载文档',
  'Git 与共享工作区',
]) {
  if (!claude.includes(heading)) {
    failures.push(`CLAUDE.md lost attention-critical section: ${heading}`);
  }
}

if (claude.includes('Pit-of-Success 红线总表') || claude.includes('| 禁止 | 后果 | 正确做法 |')) {
  failures.push(
    'CLAUDE.md contains an exhaustive redline table. Keep the full catalog in ' +
      'specs/tech_docs/pit_of_success.md and enforce mechanical rules in lint/tests.',
  );
}

// Lint diagnostics and code comments must cite the owner doc that holds the
// full invariant. CLAUDE.md has no red-line catalog, so "CLAUDE.md red-line"
// sends the reader who just hit a lint error to a section that does not exist.
const staleRedlineCitations = spawnSync(
  'git',
  [
    'grep', '-nE',
    'CLAUDE\\.md.{0,12}(red[- ]?line|红线|禁止事项|规则 [0-9]|constraint)|(red[- ]?line|红线).{0,12}CLAUDE\\.md',
    '--', 'src', 'src-tauri/src', 'scripts', 'eslint.config.js', '.dependency-cruiser.cjs',
    'src-tauri/clippy.toml', ':!scripts/verify-agent-docs.mjs',
  ],
  { cwd: root, encoding: 'utf8' },
);
if (staleRedlineCitations.status === 0) {
  failures.push(
    'Code cites a CLAUDE.md red-line that no longer exists. Point to the owner doc ' +
      '(usually specs/tech_docs/pit_of_success.md#<anchor>) instead:\n' +
      staleRedlineCitations.stdout.trimEnd(),
  );
} else if (staleRedlineCitations.status !== 1) {
  failures.push(`git grep for stale CLAUDE.md red-line citations failed: ${staleRedlineCitations.stderr}`);
}

const routedDocs = new Set(claude.match(/specs\/[A-Za-z0-9_./-]+\.md/g) ?? []);
for (const path of routedDocs) {
  if (!existsSync(resolve(root, path))) {
    failures.push(`CLAUDE.md routes to a missing document: ${path}`);
  }
}

const architecture = read('specs/ARCHITECTURE.md');
if (/所有前端 HTTP \/ SSE 流量 MUST[\s\S]{0,100}禁止.*WebView.*HTTP/.test(architecture)) {
  failures.push(
    'ARCHITECTURE.md bans every WebView HTTP request, which contradicts the registered ' +
      '/refs and /attachment data-plane exception.',
  );
}

const readme = read('README.md');
if (
  readme.includes('WebView 不直接访问 Sidecar 端口') ||
  readme.includes('WebView does not access Sidecar ports directly')
) {
  failures.push(
    'README.md states the Rust control-plane rule as an absolute ban and hides the registered ' +
      '/refs and /attachment data-plane exception.',
  );
}
if (/external runtimes? (?:go|走).*external-session\.ts/i.test(readme)) {
  failures.push(
    'README.md bypasses the SessionEngine facade by presenting external-session.ts as the runtime routing entry.',
  );
}

for (const path of [
  'specs/tech_docs/auto_update.md',
  'specs/guides/build_and_release_guide.md',
]) {
  if (/^\s*git add (?:-A|\.)\s*$/m.test(read(path))) {
    failures.push(`${path} teaches broad staging; release examples must list their intended files explicitly.`);
  }
}

if (failures.length > 0) {
  console.error('Agent documentation verification failed:\n');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(
  `Agent docs verified: CLAUDE.md ${lineCount} lines / ${byteCount} bytes; ${routedDocs.size} routed docs exist; local file links checked in ${linkedDocs.length} documents.`,
);
