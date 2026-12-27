import { createTestIndex } from './session-index-fixture.mjs';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unable to reserve test port');
  await new Promise<void>((resolveClose, reject) => {
    server.close(error => error ? reject(error) : resolveClose());
  });
  return address.port;
}

async function waitForReady(baseUrl: string, output: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health/ready`);
      if (response.ok) return;
    } catch {
      // Sidecar has not bound yet.
    }
    await delay(50);
  }
  throw new Error(`Timed out waiting for Global test sidecar:\n${output()}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;

  const waitForExit = (timeoutMs: number): Promise<boolean> => new Promise(resolveExit => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolveExit(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
    // Close the race between the caller's exitCode check and listener setup.
    if (child.exitCode !== null) finish(true);
  });

  child.kill('SIGTERM');
  if (await waitForExit(3_000)) return;
  child.kill('SIGKILL');
  if (!await waitForExit(3_000)) {
    throw new Error(`Global test sidecar did not exit after SIGKILL (pid=${child.pid ?? 'unknown'})`);
  }
}

export async function startGlobalSidecar(
  scratch: string, home: string, workspace: string,
) {
  createTestIndex(home);
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let output = '';
  const child = spawn(process.execPath, [
    '--import',
    'tsx/esm',
    resolve('src/server/index.ts'),
    '--agent-dir', workspace,
    '--port', String(port),
    '--no-pre-warm',
    '--sidecar-role', 'global',
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: join(scratch, 'tmp'),
      TEMP: join(scratch, 'tmp'),
      TMP: join(scratch, 'tmp'),
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', chunk => { output += chunk.toString(); });
  child.stderr?.on('data', chunk => { output += chunk.toString(); });

  try {
    await waitForReady(baseUrl, () => output);
    return { baseUrl, output, stop: () => stopChild(child) };
  } catch (error) {
    await stopChild(child);
    throw error;
  }
}
