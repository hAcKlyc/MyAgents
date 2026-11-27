import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const shell = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('child_process', () => ({ execFile: shell.execFile }));
vi.mock('./runtime', () => ({ getBundledNodeDir: () => null }));

describe('external CLI shell discovery', () => {
  beforeEach(() => {
    vi.resetModules();
    shell.execFile.mockReset();
    vi.stubEnv('HOME', '/myagents-test-no-home');
    vi.stubEnv('PATH', '/inherited/bin:/usr/bin');
  });
  afterEach(() => vi.unstubAllEnvs());

  it.runIf(process.platform !== 'win32')('consumes the host snapshot without probing or inheriting its envelope', async () => {
    vi.stubEnv('MYAGENTS_SHELL_SNAPSHOT_V1', JSON.stringify({
      generation: 2, path: '/new/bin:/bin', proxy: { https_proxy: 'a b\\c\nd', NO_PROXY: '', UNKNOWN: 'discard' },
    }));
    const { ensureShellPath, getShellEnv, getDetectedTerminalProxyEnv } = await import('./shell');
    expect((await ensureShellPath()).split(':')[0]).toBe('/new/bin');
    expect(getDetectedTerminalProxyEnv()).toEqual({ https_proxy: 'a b\\c\nd', NO_PROXY: '' });
    expect(getShellEnv()).not.toHaveProperty('MYAGENTS_SHELL_SNAPSHOT_V1');
    expect(shell.execFile).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== 'win32')('first use starts discovery and waits for user PATH ahead of fallback', async () => {
    const { ensureShellPath, getShellPath } = await import('./shell');
    const discovering = ensureShellPath();
    expect(shell.execFile).toHaveBeenCalledTimes(1);
    const [, args, , complete] = shell.execFile.mock.calls[0];
    expect(args.slice(0, 3)).toEqual(['-i', '-l', '-c']);
    const selected = '/user-selected-node/bin';
    const marker = args[3].split(' ').at(-1);
    complete(null, ['banner\n', marker, `PATH=${selected}:/opt/homebrew/bin:/usr/bin`, marker, ''].join('\0'));
    expect((await discovering).split(':').slice(0, 3)).toEqual([selected, '/opt/homebrew/bin', '/usr/bin']);
    expect(getShellPath().split(':')[0]).toBe(selected);
    await ensureShellPath();
    expect(shell.execFile).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.platform !== 'win32')('failed discovery completes using inherited PATH and remains usable', async () => {
    const { buildFallbackPath, ensureShellPath } = await import('./shell');
    const discovering = ensureShellPath();
    const complete = shell.execFile.mock.calls[0][3];
    complete(new Error('shell timeout'), '');
    expect(await discovering).toBe(buildFallbackPath());
    await ensureShellPath();
    expect(shell.execFile).toHaveBeenCalledTimes(1);
  });
});
