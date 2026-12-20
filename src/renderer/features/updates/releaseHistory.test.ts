import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { releaseChangelog } from '../../../../scripts/release-changelog.mjs';
import { readReleaseHistory, releaseDirectory } from './releaseHistory';

const old = { version: '0.6.9', date: '2026-12-12', bodyMarkdown: '### Added\n\n- Added' };
const latest = { ...old, version: '0.6.10' };
const encode = (rows: unknown[]) => JSON.stringify({ schemaVersion: 1, releases: rows });

it('accepts the entire actual release artifact and excludes draft material', () => {
  const source = readFileSync('CHANGELOG.md', 'utf8');
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const { catalog } = releaseChangelog(source, version);
  const rows = readReleaseHistory(JSON.stringify(catalog), []);
  expect(rows[0].version).toBe(version);
  expect(rows.length).toBeGreaterThanOrEqual(172);
});

it('rejects stale, truncated, unordered and unsupported editions before replacing the last good one', () => {
  for (const source of ['{', 'null', '{"schemaVersion":2}', encode([]), encode([latest]),
    encode([old, latest]), encode([old, old]), ...[
      { version: 'Unreleased' }, { date: '2026-02-30' }, { bodyMarkdown: '' },
      { bodyMarkdown: '### Title' }, { bodyMarkdown: '## [Unreleased]\n### Added\n- draft' },
    ].map(change => encode([{ ...latest, ...change }, old]))]) {
    expect(() => readReleaseHistory(source, [old])).toThrow();
  }
  const rows = readReleaseHistory(encode([{ ...latest, extra: true }, old]), [old]);
  expect(releaseDirectory(rows, '0.7.0')[0]).toEqual({ version: '0.7.0' });
  expect(releaseDirectory(rows, old.version)).toBe(rows);
});

it('agrees with the publisher on ordered lists and headings inside fenced samples', () => {
  const notes = '## [1.0.0] - 2026-12-19\n\n### Added\n\n1. Ordered item\n\n~~~md\n## [9.9.9]\n---\n~~~';
  const { catalog } = releaseChangelog(notes, '1.0.0');
  expect(readReleaseHistory(JSON.stringify(catalog), [])).toEqual(catalog.releases);
});
