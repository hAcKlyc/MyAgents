#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { load } from 'js-yaml';

const ROOT = process.cwd();
const VITEST_BIN = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const ALLOWED_SUFFIXES = [
  '.unit.test.ts',
  '.integration.test.ts',
  '.credentialed.test.ts',
];
const CHILD_PROCESS_ALLOWLIST = new Set([
  // On Windows, runs process.execPath only to enumerate the sealed child's env
  // names. This catches OS-level case folding without secrets or network I/O.
  'src/server/integrated-runtimes/dsh/child-environment.unit.test.ts',
  // Kills an IPC-only synthetic transcript writer at real file publication
  // boundaries. The child receives only a temporary directory and stage name.
  'src/server/session-transcript/process.integration.test.ts',
  // This regression intentionally verifies config lock serialization across
  // separate Node processes. Keep the exception narrow so future integration
  // tests cannot spawn arbitrary network-capable subprocesses unnoticed.
  'src/server/__tests__/admin-config-lock.integration.test.ts',
  // Proves dead-PID lock recovery with process.execPath running only
  // `process.exit(0)`; the child receives no URL, secret, or network input.
  'src/server/__tests__/file-lock.integration.test.ts',
  // Composes that same short-lived local child with a temp-HOME SessionStore
  // bootstrap. The child exits immediately and cannot perform network I/O.
  'src/server/__tests__/session-lock-bootstrap.integration.test.ts',
  // The synthetic Codex app-server spawns a local Node child with an inherited
  // stdout pipe to verify cancellation of the full process group. No provider runs.
  'src/server/runtimes/codex-admission.integration.test.ts',
  // Boots the real Sidecar against temp HOME/workspace directories and a
  // loopback-only HTTP port to verify the required-system-skill API contract.
  'src/server/__tests__/skills-required.integration.test.ts',
  // Builds and runs the shipped CLI plus Global/Session Sidecars against a
  // loopback-only fake Rust admission owner. Children get OS-only env, temp
  // HOME/workspaces, synthetic credentials and --no-pre-warm; no model runs.
  'src/server/inbox/external-cli-routing.integration.test.ts',
  // This regression verifies the existing MCP OAuth refresh lock across real
  // Node processes. Children share only a temp config dir and loopback server.
  'src/server/__tests__/mcp-oauth.integration.test.ts',
  // This contract test runs the real Plugin Bridge process against a temp
  // OpenClaw fixture and a loopback-only fake Rust ingress. It uses no secrets
  // and cannot reach an external service.
  'src/server/plugin-bridge/reply-transport.integration.test.ts',
  // Explicit opt-in packed DSH smoke uses local OpenSSL solely to create a
  // temporary test CA. HTTPS targets/proxies are loopback fixtures; no real
  // credential or external model is used, and the default test run skips it.
  'src/server/integrated-runtimes/dsh/process-host.native.integration.test.ts',
]);
function rel(path) {
  return relative(ROOT, path).replace(/\\/g, '/');
}

const allTests = globSync('src/**/*.test.{ts,tsx}', { exclude: ['**/node_modules/**'] }).map(rel).sort();
const files = allTests.filter(file => file.startsWith('src/server/'));
const bareServerTests = files.filter((file) => (
  !ALLOWED_SUFFIXES.some((suffix) => file.endsWith(suffix))
));

const integration = files.filter(file => file.endsWith('.integration.test.ts'));
const credentialed = files.filter(file => file.endsWith('.credentialed.test.ts'));
const dom = allTests.filter(file => file.endsWith('.test.tsx'));
const unit = allTests.filter(file => file.endsWith('.test.ts')
  && (!file.startsWith('src/server/') || file.endsWith('.unit.test.ts')));

// Ask Vitest once for file membership. Collecting individual cases would
// drop skipIf-only suites in credential-free CI and could initialize providers.
const collected = JSON.parse(execFileSync(process.execPath,
  [VITEST_BIN, 'list', '--filesOnly', '--json'],
  { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 },
));

function diffSets(expected, actual) {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  return {
    missing: expected.filter((file) => !actualSet.has(file)),
    extra: actual.filter((file) => !expectedSet.has(file)),
  };
}

const packageJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'));
const scripts = packageJson.scripts ?? {};
const workflow = load(readFileSync(join(ROOT, '.github', 'workflows', 'test.yml'), 'utf-8'));
const commands = new Set(Object.values(workflow.jobs).flatMap(job =>
  (job.steps ?? []).flatMap(step => (step.run ?? '').split(/\r?\n/).map(line => line.trim()))));

function scriptIncludes(scriptName, parts) {
  const value = String(scripts[scriptName] ?? '');
  return parts.every((part) => value.includes(part));
}

function findDirectChildProcessUsage() {
  const offenders = [];
  const nonCredentialed = files.filter((file) => !file.endsWith('.credentialed.test.ts'));
  for (const file of nonCredentialed) {
    if (CHILD_PROCESS_ALLOWLIST.has(file)) continue;
    const text = readFileSync(join(ROOT, file), 'utf-8');
    if (
      /^\s*import\s+.*['"]node:child_process['"]/m.test(text)
      || /^\s*import\s+.*['"]child_process['"]/m.test(text)
      || /^\s*(?:const|let|var)\s+.*=\s*require\(['"]node:child_process['"]\)/m.test(text)
      || /^\s*(?:const|let|var)\s+.*=\s*require\(['"]child_process['"]\)/m.test(text)
    ) {
      offenders.push(file);
    }
  }
  return offenders;
}

const childProcessOffenders = findDirectChildProcessUsage();

const errors = [];
if (bareServerTests.length > 0) {
  errors.push([
    'Server tests must use an explicit classification suffix:',
    ...bareServerTests.map((file) => `  - ${file}`),
    `Allowed suffixes: ${ALLOWED_SUFFIXES.join(', ')}`,
  ].join('\n'));
}
if (integration.length === 0) {
  errors.push('No integration tests were found; CI would not exercise stateful server coverage.');
}
if (credentialed.length === 0) {
  errors.push('No credentialed tests were found; real-provider smoke tests may have been misclassified.');
}
for (const [project, expected] of Object.entries({ unit, dom, integration, credentialed })) {
  const actual = collected.filter(row => row.projectName === project).map(row => rel(row.file));
  const diff = diffSets(expected, actual);
  if (diff.missing.length > 0 || diff.extra.length > 0) {
    errors.push([
      `Vitest project '${project}' does not match the test classification:`,
      ...diff.missing.map((file) => `  missing from project: ${file}`),
      ...diff.extra.map((file) => `  extra in project: ${file}`),
    ].join('\n'));
  }
}
if (childProcessOffenders.length > 0) {
  errors.push([
    'Non-credentialed tests must not directly import child_process:',
    ...childProcessOffenders.map((file) => `  - ${file}`),
    'Move the test to credentialed, mock the subprocess, or add a narrow allowlist entry with a comment.',
  ].join('\n'));
}
if (!scriptIncludes('test', ['test:classification', 'test:build-scripts', 'test:unit', 'test:dom', 'test:integration'])) {
  errors.push('package.json script "test" must run classification + build scripts + unit + dom + integration.');
}
for (const scriptName of ['test:changed', 'test:watch', 'coverage']) {
  if (!scriptIncludes(scriptName, ['--project unit', '--project dom', '--project integration'])) {
    errors.push(`package.json script "${scriptName}" must explicitly scope to unit/dom/integration and exclude credentialed.`);
  }
}
for (const command of [
  'npm run typecheck',
  'npm run lint',
  'npm run test:classification',
  'npm run test:unit',
  'npm run test:dom',
  'npm run test:build-scripts',
  'npm run test:integration',
  'npm run build:server',
  'npm run build:bridge',
  'npm run build:cli',
  'npm run build:web:bundle',
  'cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D clippy::disallowed_methods -D clippy::disallowed_macros',
]) {
  if (!commands.has(command)) {
    errors.push(`.github/workflows/test.yml must run: ${command}`);
  }
}

if (errors.length > 0) {
  console.error(errors.join('\n\n'));
  process.exit(1);
}

console.log('test classification ok:', unit.length, 'unit,', dom.length, 'dom,',
  integration.length, 'integration,', credentialed.length, 'credentialed');
