import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportRecentLogs } from './log-export';
import { spawn } from './utils/subprocess';

vi.mock('./utils/subprocess', () => ({ spawn: vi.fn() }));

describe('exportRecentLogs', () => {
  let root: string;
  let logs: string;
  let desktop: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'myagents-export-'));
    logs = join(root, 'logs');
    desktop = join(root, 'Desktop');
    await mkdir(logs);
    await mkdir(desktop);
    await writeFile(join(logs, 'unified-old.log'), 'expired');
    await utimes(join(logs, 'unified-old.log'), 0, 0);
    await writeFile(join(logs, 'session.log'), 'private');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it('returns no archive if only expired or non-unified logs exist', async () => {
    expect(await exportRecentLogs(logs, desktop)).toBeNull();
    expect(await readdir(desktop)).toEqual([]);
  });

  it('keeps previous exports intact and never includes their stale entries', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    await writeFile(join(logs, 'unified-first.log'), 'first');
    const first = await exportRecentLogs(logs, desktop);
    await rm(join(logs, 'unified-first.log'));
    await writeFile(join(logs, 'unified-second.log'), 'second');
    const second = await exportRecentLogs(logs, desktop);

    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
    expect(new AdmZip(first!).getEntries().map(e => e.entryName)).toEqual(['unified-first.log']);
    expect(new AdmZip(second!).getEntries().map(e => e.entryName)).toEqual(['unified-second.log']);
    expect((await readdir(desktop)).sort()).toEqual([basename(first!), basename(second!)].sort());
  });

  it.each([
    { code: 12, output: 'partial', error: /exit code 12/ },
    { code: -1, output: null, error: /exit code -1/ },
    { code: 0, output: null, error: /ENOENT/ },
    { code: 0, output: '', error: /No log archive/ },
  ])('rejects failed or missing output and cleans staging ($code, $output)', async ({ code, output, error }) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    await writeFile(join(logs, 'unified-current.log'), 'current');
    vi.mocked(spawn, { partial: true }).mockImplementationOnce(([, , archive]) => {
      if (output !== null) writeFileSync(archive, output);
      return { exited: Promise.resolve(code) };
    });
    await expect(exportRecentLogs(logs, desktop)).rejects.toThrow(error);
    expect(await readdir(desktop)).toEqual([]);
  });
});
