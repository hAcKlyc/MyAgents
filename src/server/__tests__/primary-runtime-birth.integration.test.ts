import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MANAGED_CODEX_REQUIRED_RUNTIME } from '../../shared/config-types';
import { startGlobalSidecar } from '../../test/global-sidecar-fixture';

it('validates an explicit primary Runtime at the Global birth boundary before publication', async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'myagents-primary-birth-')));
  const home = join(scratch, 'home');
  const workspace = join(scratch, 'workspace');
  const configDir = join(home, '.myagents');
  let stopSidecar: (() => Promise<void>) | undefined;
  try {
    for (const dir of [configDir, workspace, join(scratch, 'tmp')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(configDir, 'projects.json'), JSON.stringify([{ id: 'p', agentId: 'a', path: workspace }]));
    const config = {
      agents: [{ id: 'a', path: workspace, runtime: 'builtin', providerId: 'anthropic-api', model: 'claude-sonnet-5-5' }],
      providerApiKeys: { 'anthropic-api': 'test-fixture', deepseek: 'test-fixture' },
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: { status: 'installed', usable: true, installedVersion: MANAGED_CODEX_REQUIRED_RUNTIME.version },
      managedCodexAuth: { status: 'valid', authMethod: 'chatgpt' },
    };
    const configFile = join(configDir, 'config.json');
    writeFileSync(configFile, JSON.stringify(config));
    const sidecar = await startGlobalSidecar(scratch, home, workspace);
    stopSidecar = sidecar.stop;
    const sessionsUrl = sidecar.baseUrl + '/sessions';
    function birth(fields: Record<string, unknown>) {
      return fetch(sessionsUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: 'p', validateRuntimeSelection: true, ...fields }),
      });
    }

    const dsh = { runtime: 'dsh', runtimeSource: 'integrated' };
    for (const invalid of [
      { ...dsh, providerId: 'anthropic-api', model: 'claude-sonnet-5-5' },
      { ...dsh, providerId: 'deepseek', model: 'removed-model' },
      { runtime: 'codex', runtimeSource: 'system-cli', providerId: 'deepseek', model: 'deepseek-flash' },
      { runtime: 'builtin', runtimeSource: 'system-cli', providerId: 'deepseek', model: 'deepseek-flash' },
    ]) {
      expect((await birth(invalid)).status, JSON.stringify(invalid)).toBe(409);
    }
    // Managed availability is platform-specific. Even with a ready runtime, its
    // canonicalized provider must not mask an incompatible product selection.
    const mismatched = await birth({ runtime: 'codex', runtimeSource: 'managed-provider', providerId: 'deepseek' });
    expect(mismatched.ok).toBe(false);
    expect(await (await fetch(sessionsUrl)).json()).toMatchObject({ sessions: [] });

    for (const fields of [
      { ...dsh, providerId: 'deepseek', model: 'deepseek-flash' },
      { runtime: 'codex', runtimeSource: 'system-cli' },
      // Explicit compatibility snapshots may still supply an unchecked historical model.
      { runtime: 'builtin', providerId: 'deepseek', model: 'removed-model', validateRuntimeSelection: false },
    ]) {
      const { validateRuntimeSelection: _validation, ...snapshot } = fields;
      const response = await birth(fields);
      expect(await response.json()).toMatchObject({ success: true, session: snapshot });
    }
    if (process.platform !== 'linux') {
      const managed = { runtime: 'codex', runtimeSource: 'managed-provider', providerId: 'codex-sub' };
      expect(await (await birth(managed)).json()).toMatchObject({ success: true, session: managed });
      expect((await birth({ ...managed, runtimeSource: 'system-cli' })).status).toBe(409);
    }
    const historyScope = 'team:' + 'c'.repeat(64);
    const old = await (await birth({ validateRuntimeSelection: false, historyScope })).json();
    expect(old.session.historyScope).toBe(historyScope);
    expect(old.session).toMatchObject({ runtime: 'builtin', providerId: 'anthropic-api', model: 'claude-sonnet-5-5' });
    Object.assign(config.agents[0], { runtime: 'dsh', providerId: 'deepseek', model: 'deepseek-v4-pro' });
    writeFileSync(configFile, JSON.stringify(config));
    const latest = await (await birth({ validateRuntimeSelection: false })).json();
    expect(latest.session).toMatchObject({ runtime: 'dsh', providerId: 'deepseek', model: 'deepseek-v4-pro' });
    expect(latest.session.id).not.toBe(old.session.id);
    const catalog = await (await fetch(sessionsUrl)).json();
    expect(catalog.sessions).toContainEqual(expect.objectContaining({ id: old.session.id, model: 'claude-sonnet-5-5' }));
  } finally {
    await stopSidecar?.();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 45_000);
