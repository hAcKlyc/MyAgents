import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./UnifiedLogger', () => ({
  appendUnifiedLog: vi.fn(),
}));

const nativeConsole = {
  log: console.log,
  info: console.info,
  error: console.error,
  warn: console.warn,
  debug: console.debug,
};

afterEach(() => {
  console.log = nativeConsole.log;
  console.info = nativeConsole.info;
  console.error = nativeConsole.error;
  console.warn = nativeConsole.warn;
  console.debug = nativeConsole.debug;
  vi.clearAllMocks();
  vi.resetModules();
});

describe('Node unified logger stdio ownership', () => {
  it('persists patched WARN/ERROR once without mirroring them to raw stderr', async () => {
    const rawLog = vi.fn();
    const rawWarn = vi.fn();
    const rawError = vi.fn();
    const rawDebug = vi.fn();
    console.log = rawLog;
    console.warn = rawWarn;
    console.error = rawError;
    console.debug = rawDebug;

    const logger = await import('./logger');
    const { appendUnifiedLog } = await import('./UnifiedLogger');
    logger.initLogger(() => []);

    console.warn('one warning');
    console.error('one error');
    logger.sendLog('error', 'manual error');

    expect(rawWarn).not.toHaveBeenCalled();
    expect(rawError).not.toHaveBeenCalled();
    expect(vi.mocked(appendUnifiedLog)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(appendUnifiedLog).mock.calls.map(([entry]) => entry)).toEqual([
      expect.objectContaining({ level: 'warn', message: 'one warning' }),
      expect.objectContaining({ level: 'error', message: 'one error' }),
      expect.objectContaining({ level: 'error', message: 'manual error' }),
    ]);

    logger.restoreConsole();
  });

  it('intercepts console.info into unified logs as info level and restores it cleanly', async () => {
    const rawLog = vi.fn();
    const rawInfo = vi.fn();
    console.log = rawLog;
    console.info = rawInfo;

    const send = vi.fn();
    const logger = await import('./logger');
    const { appendUnifiedLog } = await import('./UnifiedLogger');
    logger.initLogger(() => [{ send } as never]);

    console.info('[test] sidecar info message');

    expect(rawInfo).toHaveBeenCalledWith('[test] sidecar info message');
    expect(vi.mocked(appendUnifiedLog)).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'bun',
        level: 'info',
        message: '[test] sidecar info message',
      }),
    );
    expect(send).toHaveBeenCalledWith(
      'chat:log',
      expect.objectContaining({
        source: 'bun',
        level: 'info',
        message: '[test] sidecar info message',
      }),
    );

    logger.restoreConsole();
    vi.mocked(appendUnifiedLog).mockClear();
    console.info('[test] after restore');
    expect(vi.mocked(appendUnifiedLog)).not.toHaveBeenCalled();
  });
});
