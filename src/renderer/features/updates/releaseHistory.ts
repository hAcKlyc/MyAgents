import { parseReleaseMarkdown, validReleaseGroups } from '../../../shared/releaseMarkdown';
import { compareVersions } from '../../../shared/utils';

export interface Release {
  version: string;
  date: string;
  bodyMarkdown: string;
}

const versionPattern = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/;

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value);
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === value;
}

// A public file may be served from a stale CDN edge. Only replace a complete
// edition with another complete edition, including any previously seen releases.
export function readReleaseHistory(source: string, previous: Release[]): Release[] {
  const catalog = JSON.parse(source);
  if (catalog?.schemaVersion !== 1 || !Array.isArray(catalog.releases) || !catalog.releases.length) {
    throw new Error('Invalid release catalog');
  }
  const seen = new Set<string>();
  const known = new Map(previous.map(row => [row.version, row.bodyMarkdown]));
  let prior: string | undefined;
  for (const row of catalog.releases) {
    const { version, date, bodyMarkdown } = row ?? {};
    if (typeof version !== 'string' || !versionPattern.test(version)
        || !version.split('.').every(n => Number.isSafeInteger(Number(n)))
        || (prior && compareVersions(version, prior) >= 0)
        || typeof date !== 'string' || !validDate(date)
        || typeof bodyMarkdown !== 'string'
        || (known.get(version) !== bodyMarkdown && !validReleaseGroups(parseReleaseMarkdown(bodyMarkdown)))) {
      throw new Error('Invalid release entry');
    }
    seen.add(version);
    prior = version;
  }
  if (previous.some(row => !seen.has(row.version))) throw new Error('Incomplete release catalog');
  return catalog.releases;
}

export interface DirectoryEntry {
  version: string;
  date?: string;
}

// A platform can be ahead of the public catalog. Its placeholder is never
// treated as published notes or used to derive a download destination.
export function releaseDirectory(releases: DirectoryEntry[], target: string | null): DirectoryEntry[] {
  if (!target || releases.some(row => row.version === target)) return releases;
  const rows: DirectoryEntry[] = [...releases];
  const index = rows.findIndex(row => compareVersions(row.version, target) < 0);
  rows.splice(index < 0 ? rows.length : index, 0, { version: target });
  return rows;
}
