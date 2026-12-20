import { afterEach, expect, it, vi } from 'vitest';
import { INTERNAL_CLI_TOKEN_ENV, INTERNAL_CLI_TOKEN_HEADER } from '../../shared/externalCliCapabilities';

afterEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

it('matches the Rust terminal credential and isolates the host and replacement process', async () => {
  const bind = async (generation: string) => {
    vi.stubEnv('MYAGENTS_SIDECAR_ID', 'test-process');
    vi.stubEnv('MYAGENTS_SIDECAR_GENERATION', generation);
    vi.stubEnv(INTERNAL_CLI_TOKEN_ENV, 'synthetic');
    const credential = await import('./cli-credential');
    credential.bindSessionCredential();
    expect(credential.managementCredential()).toBe('synthetic');
    return credential;
  };
  const first = await bind('42');
  const child = process.env[INTERNAL_CLI_TOKEN_ENV]!;
  expect(child).toBe('WyJ0ZXN0LXByb2Nlc3MiLCI0MiJd.O8ME9CAFbdtVdHxCfMsd354Rj0U7LAS7WQfxGUzmI2I');
  const request = new Request('http://127.0.0.1/', { headers: { [INTERNAL_CLI_TOKEN_HEADER]: child } });
  expect(first.matchesCredential(request, first.managementCredential())).toBe(false);
  expect(first.isRemovalCredential(request)).toBe(true);
  vi.resetModules();
  const second = await bind('43');
  expect(second.matchesCredential(request, process.env[INTERNAL_CLI_TOKEN_ENV])).toBe(false);
});
