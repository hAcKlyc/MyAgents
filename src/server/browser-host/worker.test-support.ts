import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { type WorkerClient, workerClient } from './worker-client';

// A single built Worker with no login store, reserved for loopback integration tests.
export async function startBrowserWorkerFixture(
  workspacePath: string,
  headless = true,
) {
  const token = randomUUID();
  const workerId = randomUUID();
  const executablePath = process.env.MYAGENTS_BROWSER_SMOKE_EXECUTABLE;
  if (!executablePath) throw new Error('Browser fixture executable required');
  const child = spawn(
    process.execPath,
    [resolve('src-tauri/resources/browser-worker.mjs')],
    {
      cwd: workspacePath,
      detached: process.platform !== 'win32',
      env: {
        HOME: workspacePath,
        USERPROFILE: workspacePath,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TMPDIR: workspacePath,
        TMP: workspacePath,
        TEMP: workspacePath,
        DISPLAY: process.env.DISPLAY,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  const exited = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  const line = once(output, 'line');
  child.stdin.write(
    JSON.stringify({
      workerId,
      token,
      executablePath,
      headless,
      managementPort: 1,
      managedProcessGroup: process.platform !== 'win32',
    }) + '\n',
  );
  const [message] = await Promise.race([line, exited]);
  if (typeof message !== 'string')
    throw new Error('Browser Worker exited before startup');
  const { port } = JSON.parse(message);
  const send = async (endpoint: string, data: object) => {
    const response = await fetch(`http://127.0.0.1:${port}/${endpoint}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(10_000),
    });
    return (await response.json()).ok === true;
  };
  const heartbeat = setInterval(() => {
    void send('health', {}).catch(() => {});
  }, 2000);
  heartbeat.unref();
  const client: WorkerClient = {
    async acquire(productSessionId, _mode, signal) {
      signal.throwIfAborted();
      const target = {
        productSessionId: productSessionId || randomUUID(),
        workspacePath,
        assignmentId: randomUUID(),
        token: randomUUID(),
      };
      if (!(await send('assign', { ...target, diagnostic: true })))
        throw new Error('Fixture assignment failed');
      return { ...target, port, workerId, headless };
    },
    release: (target) => send('retire', { assignmentId: target.assignmentId }),
    send: workerClient.send,
  };
  return {
    client,
    async shutdown() {
      clearInterval(heartbeat);
      await send('drain', {}).catch(() => false);
      child.stdin.end();
      await exited;
      output.close();
    },
  };
}
