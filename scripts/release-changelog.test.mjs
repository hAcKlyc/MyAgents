import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { releaseChangelog, verifyPublishedHistory } from './release-changelog.mjs';

const first = '## [0.6.10] - 2026-12-13';
const body = '> 本次亮点\n\n### Added\n\n- **功能** 描述\n  - 子项\n- 普通条目\n\n### Fixed\n\n- 修复 `x`';
const latest = first + '\n\n' + body;
const older = '## [0.6.9] - 2026-12-14\n\n### Technical\n\n- Earlier release';

test('one source yields GitHub notes and the entire published history, excluding drafts', () => {
  const input = ['# Changelog', '## [Unreleased]', '### Added', '- draft', latest, '---', older, '---'].join('\r\n\r\n');
  const { notes, catalog } = releaseChangelog('\uFEFF' + input, '0.6.10');
  assert.equal(notes, latest + '\n');
  assert.deepEqual(catalog, {
    schemaVersion: 1,
    releases: [
      { version: '0.6.10', date: '2026-12-13', bodyMarkdown: body },
      { version: '0.6.9', date: '2026-12-14', bodyMarkdown: '### Technical\n\n- Earlier release' },
    ],
  });
});

test('a real version heading ends the notes even without a divider, a code sample does not', () => {
  const example = latest + '\n\n~~~md\n## [9.9.9] - 2026-01-01\n---\n~~~';
  const result = releaseChangelog(example + '\n\n' + older, '0.6.10');
  assert.equal(result.notes, example + '\n');
  assert.equal(result.catalog.releases.length, 2);
});

test('refuses a missing or mismatched latest version, duplicate, reversed order or malformed history', () => {
  assert.throws(() => releaseChangelog('## [Unreleased]', '0.6.10'), /newest release/);
  assert.throws(() => releaseChangelog(latest, '0.6.9'), /newest release/);
  for (const invalid of [latest, older.replace('0.6.9', '0.7.0'), '## [Unreleased]',
    older.replace('0.6.9', 'v0.6.9'), older.replace('12-14', '02-30'), '## [0.6.9] - 2026-12-13']) {
    assert.throws(() => releaseChangelog(latest + '\n\n' + invalid, '0.6.10'), /release/);
  }
  assert.throws(() => releaseChangelog(latest + '\n\n### Changed', '0.6.10'), /sections/);
});

test('the bundled history starts at the app version and includes every published section exactly once', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const md = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const versions = [...md.matchAll(/^## \[([\d.]+)\] - /gm)].map(match => match[1]);
  const { catalog } = releaseChangelog(md, version);
  assert.deepEqual(catalog.releases.map(r => r.version), versions);
  assert.ok(catalog.releases.every(r => r.bodyMarkdown && !r.bodyMarkdown.endsWith('---')));
});

test('only prepends releases and rejects edits to existing bodies or dates even with a new head', () => {
  const { catalog: previous } = releaseChangelog(older, '0.6.9');
  const { catalog: next } = releaseChangelog(latest + '\n\n' + older, '0.6.10');
  verifyPublishedHistory(previous, next);
  verifyPublishedHistory(next, next);
  assert.throws(() => verifyPublishedHistory(next, previous), /overwrite/);
  for (const change of [{ bodyMarkdown: '### Fixed\n- rewritten' }, { date: '2026-12-31' }]) {
    const modified = structuredClone(next);
    Object.assign(modified.releases[1], change);
    assert.throws(() => verifyPublishedHistory(previous, modified), /overwrite/);
  }
});
