import { describe, expect, it } from 'vitest';
import { agentRuntimePreferenceForRuntime } from './integrated-runtimes/identity';
import { getWorkerPermissionModes, limitWorkerDescription, normalizeWorkerAgent, workerNameError } from './workerAgents';
import type { RuntimeType } from './types/runtime';

const identity = { id: 'worker-a', createdAt: '2026-12-08', updatedAt: '2026-12-08' };
const draft = { name: ' CodE Review ', runtimePreference: agentRuntimePreferenceForRuntime('builtin'),
  permissionMode: 'fullAgency', providerId: 'deepseek' };

describe('Worker Agent presets', () => {
  it.each<[RuntimeType, string[]]>([
    ['builtin', ['fullAgency']],
    ['dsh', ['workspace-autonomous', 'full-autonomous']],
    ['claude-code', ['bypassPermissions', 'dontAsk']],
    ['codex', ['no-restrictions']],
    ['antigravity', ['dangerously-skip-permissions']],
  ])('restricts %s to its unattended product options', (runtime, modes) => {
    expect(getWorkerPermissionModes(runtime).map(mode => mode.value)).toEqual(modes);
  });

  it('normalizes name and retains stable identity and optional defaults', () => {
    const worker = normalizeWorkerAgent(draft, [], identity);
    expect(worker).toMatchObject({ id: 'worker-a', name: 'CodE Review', runtime: 'builtin', model: undefined, reasoningEffort: undefined });
    expect(workerNameError('code review', [worker])).toBe('duplicateName');
    expect(workerNameError('code review', [worker], worker.id)).toBeUndefined();
    expect(workerNameError('Code\nReview', [])).toBe('invalidName');
    expect(() => normalizeWorkerAgent({ ...draft, permissionMode: 'auto' }, [], identity)).toThrow('invalidPermission');
  });

  it('uses the same 50 visible-character boundary for typing, paste and saves', () => {
    const text = '工'.repeat(49) + '👩‍💻';
    expect(limitWorkerDescription(text + '作')).toBe(text);
    expect(normalizeWorkerAgent({ ...draft, description: text }, [], identity).description).toBe(text);
    expect(() => normalizeWorkerAgent({ ...draft, description: text + '作' }, [], identity)).toThrow('invalidDescription');
  });
});
