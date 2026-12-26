import { beforeEach, expect, it, vi } from 'vitest';
import { readHeartbeatChecklist } from './heartbeat-checklist';

const fs = vi.hoisted(() => ({ readFileSync: vi.fn(), writeFileSync: vi.fn() }));
vi.mock('node:fs', () => fs);
const path = '/workspace/HEARTBEAT.md';
const fail = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
beforeEach(() => vi.resetAllMocks());

it('returns existing text verbatim without a write', () => {
  fs.readFileSync.mockReturnValue('user checklist');
  expect(readHeartbeatChecklist(path)).toBe('user checklist');
  expect(fs.writeFileSync).not.toHaveBeenCalled();
});

it.each(['EIO', 'EACCES', 'EISDIR'])('never recreates an unreadable checklist (%s)', code => {
  fs.readFileSync.mockImplementation(fail(code));
  expect(readHeartbeatChecklist(path)).toBe('');
  expect(fs.writeFileSync).not.toHaveBeenCalled();
});

it.each(['EEXIST', 'EROFS', undefined])('initializes exclusively and lets pending events proceed (%s)', code => {
  fs.readFileSync.mockImplementation(fail('ENOENT'));
  if (code) fs.writeFileSync.mockImplementation(fail(code));
  expect(readHeartbeatChecklist(path)).toBe('');
  expect(fs.writeFileSync).toHaveBeenCalledExactlyOnceWith(path, expect.stringContaining('description:'), { encoding: 'utf8', flag: 'wx' });
});
