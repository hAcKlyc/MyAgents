import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parseReleaseMarkdown, validReleaseGroups } from '../src/shared/releaseMarkdown.ts';
import { compareVersions, stripBom } from '../src/shared/utils.ts';


const releaseHeading = /^## \[((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})\] - (\d{4}-\d{2}-\d{2})$/;

/** Slice the original Markdown at top-level headings only. Preserve inline formatting and nested lists. */
export function releaseChangelog(source, expectedVersion) {
  const markdown = stripBom(source).replace(/\r\n?/g, '\n');
  const children = parseReleaseMarkdown(markdown);
  const releases = [];
  let notes;
  let unreleased = false;
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.type !== 'heading' || node.depth !== 2) continue;
    const heading = markdown.slice(node.position.start.offset, node.position.end.offset);
    if (heading === '## [Unreleased]' && !unreleased && !releases.length) {
      unreleased = true;
      continue;
    }
    const match = releaseHeading.exec(heading);
    if (!match) throw new Error(`Invalid release heading at line ${node.position.start.line}: ${heading}`);
    const [, version, date] = match;
    const day = new Date(date);
    if (Number.isNaN(day.valueOf()) || day.toISOString().slice(0, 10) !== date) {
      throw new Error(`Invalid release date for ${version}: ${date}`);
    }
    if (releases.length && compareVersions(version, releases.at(-1).version) >= 0) {
      throw new Error(`Duplicate or out-of-order release: ${version}`);
    }
    let end = i + 1;
    while (end < children.length && !(children[end].type === 'heading' && children[end].depth === 2)) end++;
    const body = children.slice(i + 1, end);
    if (body.at(-1)?.type === 'thematicBreak') body.pop();
    if (!validReleaseGroups(body)) {
      throw new Error(`Expected release sections and list entries for ${version}`);
    }
    const bodyEnd = body.at(-1).position.end.offset;
    const bodyMarkdown = markdown.slice(node.position.end.offset, bodyEnd).trim();
    if (!releases.length) notes = markdown.slice(node.position.start.offset, bodyEnd) + '\n';
    releases.push({ version, date, bodyMarkdown });
    i = end - 1;
  }
  if (!releases.length || releases[0].version !== expectedVersion) {
    throw new Error(`Expected newest release ${expectedVersion}, found ${releases[0]?.version ?? 'none'}`);
  }
  return { notes, catalog: { schemaVersion: 1, releases } };
}

// A public release can only prepend editions to the previously published
// catalog. Check every historical body and date, even when the head changes.
export function verifyPublishedHistory(previous, next) {
  const rows = previous?.releases;
  if (previous?.schemaVersion !== 1 || !Array.isArray(rows) || !rows.length ||
      !isDeepStrictEqual(rows, next.releases.slice(-rows.length))) {
    throw new Error('Refusing to overwrite incompatible history or change an existing release');
  }
}

// With no output directory this is a read-only preflight. Generate both files from one pinned commit.
if (import.meta.main) {
  const { values: { sha, version, 'out-dir': out } } = parseArgs({
    options: { sha: { type: 'string' }, version: { type: 'string' }, 'out-dir': { type: 'string' } },
  });
  if (sha !== undefined && !/^[0-9a-f]{40}$/.test(sha)) throw new Error('Expected a full commit SHA');
  if (out !== undefined && (!out || !sha || !version)) throw new Error('Output requires --sha, --version and --out-dir');
  const read = file => sha
    ? execFileSync('git', ['show', `${sha}:${file}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    : readFileSync(file, 'utf8');
  const appVersion = JSON.parse(read('package.json')).version;
  if (version !== undefined && version !== appVersion) throw new Error(`Expected package version ${version}, found ${appVersion}`);
  const { notes, catalog } = releaseChangelog(read('CHANGELOG.md'), appVersion);
  if (out) {
    writeFileSync(join(out, 'notes.md'), notes, { flag: 'wx' });
    writeFileSync(join(out, 'changelog.json'), JSON.stringify(catalog) + '\n', { flag: 'wx' });
  }
  console.log(`v${appVersion} · ${catalog.releases.length} releases · ${out || 'validation only'}`);
}
