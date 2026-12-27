import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const cases = JSON.parse(readFileSync(join(root, 'src/shared/__fixtures__/memory-rule-discovery.json'), 'utf8'));
const scripts = {
  gardener: join(root, 'bundled-skills/myagents-memory-gardener/scripts/memory_lint.py'),
  molt: join(root, 'bundled-skills/myagents-memory-molt/scripts/prepare_molt.py'),
};
function workspace(t) {
  const repo = mkdtempSync(join(tmpdir(), 'memory-architecture-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, '.claude/rules'), { recursive: true });
  return repo;
}
function run(kind, repo, ...args) {
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-B', scripts[kind], '--repo', repo, ...args], { encoding: 'utf8', cwd: repo });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  return result.stdout;
}
function rule(repo, name, content = '- Existing principle\n') {
  writeFileSync(join(repo, '.claude/rules', name), content);
}
function progress(repo) {
  const folder = join(repo, 'memory/molts');
  return readFileSync(join(folder, readdirSync(folder).find(name => name.endsWith('.progress.md'))), 'utf8');
}
for (const { name, matches } of cases) {
  test(`Rust and both maintenance scripts recognize the same memory filename: ${name}`, t => {
    const repo = workspace(t);
    rule(repo, name, '- unique belief\n');
    const report = JSON.parse(run('gardener', repo, '--json'));
    assert.equal(report.some(item => item.check === 'budget' && item.message.includes(name)), matches);
    assert.ok(!report.some(item => item.check === 'substrate' && item.level !== 'INFO'));
    run('molt', repo, '--init-progress');
    const notes = progress(repo);
    assert.equal(notes.includes(`.claude/rules/${name}`), matches);
    assert.ok(!notes.includes('unique belief'));
    assert.deepEqual(readdirSync(join(repo, '.claude/rules')), [name]);
  });
}
test('custom and multiple memory files are all audited without synthesizing optional layers', t => {
  const repo = workspace(t);
  rule(repo, '06-MEMORY.md', '- first principle\n');
  rule(repo, 'other-MeMoRy.MD', '- second principle; memory/topics/missing.md\n' + 'x'.repeat(52 * 1024));
  rule(repo, 'custom-rules.md');
  const report = JSON.parse(run('gardener', repo, '--json'));
  assert.ok(report.some(item => item.check === 'pointer' && item.level === 'RED'));
  assert.ok(report.some(item => item.check === 'budget' && item.level === 'WARN' && item.message.includes('other-MeMoRy.MD')));
  const preparation = run('molt', repo);
  for (const name of ['06-MEMORY.md', 'other-MeMoRy.MD', 'custom-rules.md']) assert.ok(preparation.includes(name));
  assert.ok(!preparation.includes('MISSING'));
  run('molt', repo, '--init-progress');
  const notes = progress(repo);
  assert.ok(notes.includes('.claude/rules/06-MEMORY.md'));
  assert.ok(notes.includes('.claude/rules/other-MeMoRy.MD'));
  assert.doesNotMatch(notes, /custom-rules\.md|first principle|second principle/);
  assert.equal(readdirSync(join(repo, '.claude/rules')).length, 3);
});
test('Timo audits six rules, lists both log layouts and keeps each Bot’s notes separate', t => {
  const repo = workspace(t);
  const names = readdirSync(join(root, 'bundled-workspaces/timo/.claude/rules')).filter(name => name.endsWith('.md'));
  assert.equal(names.length, 6);
  const recent = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const paths = [
    `memory/${recent}.md`, `memory/daily/${recent}.md`,
    'memory/channels/feishu/bot-one/group/chat_id/same%2Fid.md',
    'memory/channels/feishu/bot-two/group/chat_id/same%2Fid.md',
  ];
  for (const path of [...paths, 'memory/channels/README.md', 'memory/daily/2000-01-01.md']) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), '## 结论\n业务原文\n');
  }
  for (const name of names) rule(repo, name);
  rule(repo, '03-TEAM.md', [
    `${paths[2]}#结论`, `${paths[3]}#旧结论`, paths[1],
    'memory/channels/feishu/bot-one/direct/user_id/missing.md',
  ].join('\n'));
  const report = JSON.parse(run('gardener', repo, '--json'));
  const pointers = report.filter(item => item.check === 'pointer');
  assert.equal(pointers.length, 2);
  assert.ok(pointers.some(item => item.level === 'WARN' && item.message.includes('bot-two')));
  assert.ok(pointers.some(item => item.level === 'RED' && item.message.includes('missing.md')));
  const preparation = run('molt', repo);
  for (const path of paths) assert.ok(preparation.includes(path), path);
  assert.doesNotMatch(preparation, /README|2000-01-01|业务原文/);
  run('molt', repo, '--init-progress');
  const notes = progress(repo);
  for (const name of names) {
    assert.ok(report.some(item => item.check === 'budget' && item.message.includes(name)), name);
    assert.ok(notes.includes(name), name);
  }
});
test('Team memory helpers skip linked log and channel directories', { skip: process.platform === 'win32' }, t => {
  const repo = workspace(t);
  const external = workspace(t);
  const recent = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  mkdirSync(join(repo, 'memory/channels'), { recursive: true });
  writeFileSync(join(external, `${recent}.md`), 'example');
  symlinkSync(external, join(repo, 'memory/daily'));
  symlinkSync(external, join(repo, 'memory/channels/linked'));
  rule(repo, '06-MEMORY.md', `memory/channels/linked/${recent}.md#result`);
  const pointers = JSON.parse(run('gardener', repo, '--json')).filter(item => item.check === 'pointer');
  assert.equal(pointers.length, 1);
  assert.equal(pointers[0].level, 'INFO');
  assert.ok(!run('molt', repo).includes(recent + '.md'));
});
test('inspecting an idle workspace needs no setup and creates no maintenance files', t => {
  const repo = workspace(t);
  run('molt', repo);
  run('gardener', repo, '--json');
  assert.deepEqual(readdirSync(repo), ['.claude']);
  assert.deepEqual(readdirSync(join(repo, '.claude/rules')), []);
});
test('Gardener treats an old optional timestamp as neither a missed run nor a reason to write', t => {
  const repo = workspace(t);
  const folder = join(repo, 'memory/gardener');
  mkdirSync(folder, { recursive: true });
  const state = '{"last_run":"2020-01-01T00:00:00"}';
  writeFileSync(join(folder, 'state.json'), state);
  const report = JSON.parse(run('gardener', repo, '--json'));
  assert.ok(!report.some(item => item.check === 'dead-man'));
  assert.equal(readFileSync(join(folder, 'state.json'), 'utf8'), state);
  assert.deepEqual(readdirSync(folder), ['state.json']);
});
test('Gardener checks Unicode topics and distinguishes missing files from uncertain anchors', t => {
  const repo = workspace(t);
  const topics = join(repo, 'memory/topics');
  mkdirSync(topics, { recursive: true });
  writeFileSync(join(topics, '项目甲.md'), '## 讨论结果\n## First Draft\n<a id="old"></a>\n');
  rule(repo, '04-MEMORY.md', [
    'memory/topics/项目甲.md#讨论结果',
    'memory/topics/项目甲.md#first-draft',
    'memory/topics/项目甲.md#old',
    'memory/topics/项目甲.md#已移除',
    'memory/topics/项目乙.md',
  ].join('\n'));
  const pointers = JSON.parse(run('gardener', repo, '--json')).filter(item => item.check === 'pointer');
  assert.equal(pointers.length, 2);
  assert.ok(pointers.some(item => item.level === 'RED' && item.message.includes('项目乙.md')));
  assert.ok(pointers.some(item => item.level === 'WARN' && item.message.includes('项目甲.md#已移除')));
});
test('Gardener reports combined rule size without double counting files matching multiple roles', t => {
  const repo = workspace(t);
  rule(repo, 'USER-MEMORY.md', 'a'.repeat(10 * 1024));
  rule(repo, '06-memory.md', 'b'.repeat(20 * 1024));
  const report = JSON.parse(run('gardener', repo, '--json'));
  assert.ok(report.some(item => item.check === 'budget' && item.level === 'INFO' && item.message.includes('30.0KB')));
});
test('Molt offers dated topics and Gardener clues without copying them into notes or prescribing action', t => {
  const repo = workspace(t);
  mkdirSync(join(repo, 'memory/topics'), { recursive: true });
  mkdirSync(join(repo, 'memory/gardener'), { recursive: true });
  writeFileSync(join(repo, 'memory/topics/交付.md'), 'Last Updated: 2024-01-03\n');
  writeFileSync(join(repo, 'memory/gardener/flags-for-molt.md'), '- 复查交付条件\n');
  const preparation = run('molt', repo);
  assert.match(preparation, /交付\.md \| 2024-01-03/);
  assert.ok(preparation.includes('复查交付条件'));
  assert.doesNotMatch(preparation, /stalled/i);
  run('molt', repo, '--init-progress');
  const notes = progress(repo);
  assert.ok(notes.includes('memory/gardener/flags-for-molt.md'));
  assert.ok(!notes.includes('复查交付条件'));
});
test('optional notes never replace a report, hide its promises, or advance a run after interruption', t => {
  const repo = workspace(t);
  const folder = join(repo, 'memory/molts');
  mkdirSync(folder, { recursive: true });
  const report = '2025-01-01-molt-001.md';
  const draft = '2025-01-02-molt-002.progress.md';
  writeFileSync(join(folder, report), '## 给下次 molt 的承诺\n- 复查交付周期\n');
  writeFileSync(join(folder, '2025-01-01-molt-001.progress.md'), 'working notes');
  writeFileSync(join(folder, draft), 'unfinished work');
  const preparation = run('molt', repo);
  assert.ok(preparation.includes(report));
  assert.ok(preparation.includes('复查交付周期'));
  assert.ok(preparation.includes(draft));
  run('molt', repo, '--init-progress');
  assert.equal(readFileSync(join(folder, draft), 'utf8'), 'unfinished work');
  assert.equal(readdirSync(folder).length, 3);
  const lint = JSON.parse(run('gardener', repo, '--json')).filter(item => item.check === 'molt');
  assert.equal(lint.length, 1);
  assert.equal(lint[0].level, 'INFO');
  assert.ok(lint[0].message.includes(report));

  writeFileSync(join(folder, '2025-01-02-molt-002.md'), '## Next Molt Promises\n- Check delivery\n');
  run('molt', repo, '--init-progress');
  const next = readdirSync(folder).find(name => name.endsWith('-molt-003.progress.md'));
  assert.ok(next);
  const notes = readFileSync(join(folder, next), 'utf8');
  assert.ok(run('molt', repo).includes('Check delivery'));
  assert.ok(notes.includes('2025-01-02-molt-002.md'));
  assert.ok(!notes.includes('Check delivery'));
  assert.doesNotMatch(notes, /\[ \]|Required Outputs|at least \d/i);
});
test('a first draft can be resumed without a report or a prior run', t => {
  const repo = workspace(t);
  run('molt', repo, '--init-progress');
  run('molt', repo, '--init-progress');
  assert.equal(readdirSync(join(repo, 'memory/molts')).length, 1);
  const report = JSON.parse(run('gardener', repo, '--json'));
  assert.ok(!report.some(item => item.check === 'molt'));
});
test('empty or absent rule directory does not demand a default file set', t => {
  const repo = workspace(t);
  for (const remove of [false, true]) {
    if (remove) rmSync(join(repo, '.claude'), { recursive: true });
    const report = JSON.parse(run('gardener', repo, '--json'));
    assert.ok(!report.some(item => item.check === 'substrate' && item.level !== 'INFO'));
    assert.ok(!run('molt', repo).includes('MISSING'));
  }
});
test('nested files, directories and symlinks do not masquerade as direct rules', { skip: process.platform === 'win32' }, t => {
  const repo = workspace(t);
  const rules = join(repo, '.claude/rules');
  mkdirSync(join(rules, 'nested-memory.md'));
  writeFileSync(join(rules, 'nested-memory.md/MEMORY.md'), '- nested\n');
  writeFileSync(join(repo, 'external.md'), '- linked\n');
  symlinkSync(join(repo, 'external.md'), join(rules, 'link-memory.md'));
  const report = JSON.parse(run('gardener', repo, '--json'));
  assert.ok(!report.some(item => item.check === 'budget'));
  run('molt', repo, '--init-progress');
  assert.ok(!progress(repo).includes('link-memory.md'));
  assert.ok(!progress(repo).includes('nested-memory.md'));
});
