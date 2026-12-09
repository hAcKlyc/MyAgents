import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripBom } from '../../shared/utils';
import type { DispatchGuardResult } from '../session-core/turn-queue';
import { withFileLock } from './file-lock';
import { getHomeDirOrNull } from './platform';

export function withBindingFiles<T>(peer: string | undefined, commit: () => Promise<T>): Promise<T> {
  const home = getHomeDirOrNull();
  if (!home) throw new Error('Agent workspace is unavailable');
  const root = join(home, '.myagents');
  // Match Workspace removal and Agent settings sync lock order.
  return withFileLock({ lockPath: join(root, 'projects.json.lock') }, () =>
    withFileLock({ lockPath: join(root, 'config.json.lock') }, () =>
      peer ? withFileLock({ lockPath: `${peer}.lock` }, commit) : commit()));
}

export function isBindingPathComponent(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[. ]$|[\\/:]/.test(value) && !value.includes('\0');
}

function isPeerStatePath(file: string): boolean {
  const parts = file.split('/');
  if (parts[0] === 'im_bots' && parts.length === 3) {
    return isBindingPathComponent(parts[1]) && parts[2] === 'state.json';
  }
  return parts.length === 5 && parts[0] === 'agents' && isBindingPathComponent(parts[1])
    && parts[2] === 'channels' && isBindingPathComponent(parts[3]) && parts[4] === 'state.json';
}

interface BindingCheck {
  steps: (string | { key: string; values: string[] })[];
  fields: string[];
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

function observe(path: string, checks: BindingCheck[]): unknown[] {
  let root: unknown;
  try {
    root = JSON.parse(stripBom(readFileSync(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return checks.map(({ steps, fields }) => {
    let rows = [root];
    for (const step of steps) {
      const members = rows.flatMap(row => Array.isArray(row) ? row : [row]);
      rows = typeof step === 'string'
        ? members.map(row => field(row, step)).filter(row => row !== undefined)
        : members.filter(row => step.values.some(value => field(row, step.key) === value));
    }
    return rows.map(row => fields.map(key => key.split('.').reduce(field, row) ?? null));
  });
}

export function bindingCommitEvidence(evidence: unknown, stale: () => DispatchGuardResult, stillCurrent = () => true): DispatchGuardResult {
  const home = getHomeDirOrNull();
  if (!home || !Array.isArray(evidence) || evidence.length < 2 || evidence.length > 3) return stale();
  const files: { path: string; checks: BindingCheck[]; values: unknown[] }[] = [];
  for (const [index, record] of evidence.entries()) {
    if (typeof record?.file !== 'string' || !Array.isArray(record.checks) || !Array.isArray(record.values)) return stale();
    const file = record.file.replaceAll('\\', '/');
    if (index === 0 ? file !== 'projects.json' : index === 1 ? file !== 'config.json'
      : !isPeerStatePath(file)) return stale();
    files.push({ path: join(home, '.myagents', file), checks: record.checks, values: record.values });
  }
  const validateAtCommit = (): DispatchGuardResult => {
    try {
      if (stillCurrent() && files.every(({ path, checks, values }) => JSON.stringify(observe(path, checks)) === JSON.stringify(values))) {
        return { accepted: true };
      }
    } catch {
      // An unreadable owner file cannot prove that the decision is still current.
    }
    return stale();
  };
  return {
    accepted: true,
    validateAtCommit,
    withBindingAuthority: commit => withBindingFiles(files[2]?.path, async () => {
      const result = validateAtCommit();
      if (!result.accepted) throw new Error(result.error);
      return commit();
    }),
  };
}
