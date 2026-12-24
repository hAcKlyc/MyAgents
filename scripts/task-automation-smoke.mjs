import { createTestIndex } from '../src/test/session-index-fixture.mjs';
// Launched by management_api::task_automation_smoke in an isolated home.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const home = process.env.MYAGENTS_TASK_SMOKE_HOME;
assert.equal(home, homedir());
const dir = join(home, 'workspace');
await mkdir(dir);
const save = (file, value) => writeFile(join(home, '.myagents', file), JSON.stringify(value));
await save('projects.json', [{ id: 'w', name: 'Fixture', path: dir, agentId: 'a' }]);
await save('config.json', { agents: [{ id: 'a', name: 'Fixture', permissionMode: 'auto', enabled: false }] });
createTestIndex(home, [
  {
    id: 'source-session',
    source: 'desktop',
    agentDir: dir,
    projectId: 'w',
    title: 'Check',
    createdAt: 't',
    lastActiveAt: 't',
    permissionMode: 'auto',
  },
]);
await writeFile(join(dir, 'report.md'), 'Check the build.');
const server = join(home, 'server.mjs');
const cli = join(home, 'myagents.cjs');
await copyFile('resources/server-dist.js', server);
await cp('resources/pdfjs', join(home, 'pdfjs'), { recursive: true });
await copyFile('resources/cli/myagents.cjs', cli);
const socket = createServer();
await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
const port = String(socket.address().port);
await new Promise((resolve) => socket.close(resolve));
const env = {
  PATH: process.env.PATH,
  HOME: home,
  USERPROFILE: home,
  MYAGENTS_INTERNAL_CLI_TOKEN: 'local-fixture',
  MYAGENTS_PORT: port,
  MYAGENTS_SESSION_ID: 'source-session',
  MYAGENTS_SIDECAR_ID: 'source-session',
  MYAGENTS_MANAGEMENT_PORT: process.argv[2],
};
const sidecar = spawn(
  process.execPath,
  [
    server,
    '--agent-dir',
    dir,
    '--port',
    port,
    '--sidecar-role',
    'session',
    '--no-pre-warm',
    '--session-id',
    'source-session',
  ],
  { cwd: home, env, stdio: 'ignore' },
);
function task(args, ok = true) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'task', ...args, '--json'], {
    cwd: dir,
    env,
    timeout: 10000,
    encoding: 'utf8',
  });
  assert.equal(status === 0, ok, args.join(' ') + ' ' + stdout + ' ' + stderr);
  const response = JSON.parse(stdout || stderr);
  assert.equal(response.success, ok);
  const receipt = response.data?.receipt;
  console.log(
    args[0],
    receipt?.outcome ?? response.code ?? 'ok',
    receipt?.taskId ?? '',
    receipt?.budget?.used ?? '',
  );
  return response;
}
try {
  for (let n = 0; n < 120; n++) {
    if (
      await fetch('http://127.0.0.1:' + port + '/health')
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await delay(100);
  }
  const wake = [
    'wake',
    '--after',
    '20m',
    '--for',
    '2h',
    '--max-executions',
    '2',
    '--prompt',
    'Check build 42',
    '--idempotency-key',
    'build-42',
  ];
  assert.equal(task([...wake, '--dry-run']).dryRun, true);
  const first = task(wake).data.receipt;
  assert.equal(first.status, 'running');
  assert.equal(first.session.id, 'source-session');
  assert.equal(first.budget.remaining, 2);
  assert.equal(first.budget.aiCanExit, false);
  const replay = task(wake).data.receipt;
  assert.equal(replay.replayed, true);
  assert.equal(replay.taskId, first.taskId);
  assert.equal(replay.nextExecutionAt, first.nextExecutionAt);
  const lookup = task(['get', '--idempotency-key', 'build-42']).data.receipt;
  assert.equal(lookup.taskId, first.taskId);
  assert.ok(JSON.stringify(task(['list', '--session', 'current', '--active']).data).includes(first.taskId));
  const updated = task(['update', first.taskId, '--after', '30m']).data.receipt;
  assert.ok(updated.nextExecutionAt > first.nextExecutionAt);
  assert.equal(updated.session.id, first.session.id);
  assert.equal(task(['stop', first.taskId, '--if-waiting']).data.receipt.status, 'stopped');
  assert.equal(task(wake).data.receipt.status, 'stopped');
  assert.deepEqual(task(['runs', first.taskId, '--full']).data, []);
  task(['rerun', first.taskId, '--after', '20m', '--remaining', '2', '--for', '2h']);
  task(['stop', first.taskId, '--if-waiting']);
  const draft = task(['create', '--every', '30m', '--prompt-file', 'report.md', '--for', '8h']).data.receipt;
  assert.equal(draft.outcome, 'saved');
  assert.equal(draft.nextExecutionAt, null);
  const enabled = task(['enable', draft.taskId]).data.receipt;
  assert.ok(enabled.nextExecutionAt > Date.now() + 29 * 60000);
  const rejected = task(['update', draft.taskId, '--name', 'Rename while enabled'], false);
  assert.equal(rejected.code, 'update_rejected_running');
  assert.match(rejected.recoveryHint.message, /Task Center/);
  assert.equal(task(['enable', draft.taskId]).data.receipt.changed, false);
  task(['stop', draft.taskId]);
  const calendar = task([
    'create',
    '--cron',
    '0 9 * * 1-5',
    '--timezone',
    'Asia/Shanghai',
    '--prompt-file',
    'report.md',
  ]).data.receipt;
  assert.equal(calendar.next.timezone, 'Asia/Shanghai');
  const body = await readFile(join(home, '.myagents', 'tasks', draft.taskId, 'task.md'), 'utf8');
  assert.equal(body.trim(), 'Check the build.');
  task(['update', draft.taskId, '--now'], false);
  assert.equal(task(['get', draft.taskId]).data.receipt.budget.deadline, draft.budget.deadline);
  // Parse the literal examples without a shell. Only fixture paths and IDs are substituted.
  const skills = '../bundled-skills';
  const reference = await readFile(
    join(skills, 'myagents-task-automation/references/command-detector.md'),
    'utf8',
  );
  const spec = reference.split('```json')[1].split('```')[0];
  await writeFile(join(dir, 'ci-detector.json'), spec);
  await writeFile(join(dir, 'daily.md'), 'Summarize the day.');
  await writeFile(join(dir, 'candidate.md'), 'Check one deployment.');
  task(['trigger', 'validate', '--spec-file', 'ci-detector.json']);
  const substitutes = {
    '<workspaceId>': 'w',
    '<recordId>': 'fixture-record',
    '<proposalKey>': 'proposal',
    '<absolute-candidate-task.md>': join(dir, 'candidate.md'),
    'build-42': 'fixture-key',
  };
  let examples = 0;
  for (const skill of ['myagents-task-automation', 'myagents-task-alignment', 'myagents-cli']) {
    const markdown = await readFile(join(skills, skill, 'SKILL.md'), 'utf8');
    for (const line of markdown.match(/^myagents task (?:create|wake) .+$/gm) ?? []) {
      const args = line
        .match(/"[^"]+"|[^\s]+/g)
        .slice(2)
        .filter((v) => v !== '--json')
        .map((v) => {
          const value = v.replace(/^"|"$/g, '');
          return substitutes[value] ?? value;
        });
      const result = task(args);
      examples++;
      if (args.includes('--dry-run')) {
        assert.equal(result.dryRun, true);
        continue;
      }
      const { receipt } = result.data;
      assert.equal(receipt.budget.used, 0);
      assert.equal(receipt.status, args[0] === 'wake' || args.includes('--enable') ? 'running' : 'todo');
      if (args.includes('--trigger-file')) assert.equal(receipt.next.kind, 'check');
      if (receipt.status === 'running') task(['stop', receipt.taskId, '--if-waiting']);
    }
  }
  assert.ok(examples >= 8);
  for (const args of [
    ['reschedule', '--turn', 'old', '--after', '20m'],
    ['exit', '--turn', 'old', '--reason', 'done'],
  ]) {
    assert.equal(task(args, false).code, 'TASK_TURN_INVALID');
  }
} finally {
  sidecar.kill();
}
