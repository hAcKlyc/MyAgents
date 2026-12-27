import { act, renderHook, waitFor } from '@testing-library/react';
import { useCronTask } from '@/hooks/useCronTask';
import { beforeEach, expect, it, vi } from 'vitest';
import { createAndStartCronTask } from './cronTaskClient';
import type { CronTaskConfig } from '@/types/cronTask';

const io = vi.hoisted(() => ({ invoke: vi.fn(), mkdir: vi.fn(), writeFile: vi.fn(), remove: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: io.invoke }));
vi.mock('@tauri-apps/plugin-fs', () => io);
vi.mock('@tauri-apps/api/path', () => ({ join: async (...parts: string[]) => parts.join('/') }));
vi.mock('@/config/services/configStore', () => ({ getConfigDir: async () => '/test/.myagents' }));
vi.mock('@/utils/debug', () => ({ isDebugMode: () => false }));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn() }));
vi.mock('@/analytics', () => ({ track: vi.fn() }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));

const config = { workspacePath: '/project', sessionId: 'session', prompt: 'compare' } as CronTaskConfig;
const file = new File([], 'pasted.png', { type: 'image/png' });
const prepared = { id: '1', source: 'attachment_ref' as const, relativePath: 'pending/1.png', file, preview: '' };
const pasted = { id: '2', file, preview: 'data:image/png;base64,iVBORw0KGgo=' };
beforeEach(() => {
    vi.resetAllMocks();
    io.remove.mockResolvedValue(undefined);
    io.invoke.mockResolvedValue({ task: { id: 'saved' }, error: 'scheduler failed' });
});

it('uses the original text-only command even for existing workspace links', async () => {
    const plain = { ...config, prompt: 'inspect @myagents_files/example.png' };
    await createAndStartCronTask(plain);
    expect(io.invoke).toHaveBeenCalledWith('cmd_create_and_start_cron_task', { config: plain });
    expect(io.mkdir).not.toHaveBeenCalled();
});

it('hands off only ordered references, including an empty File backed by an existing attachment', async () => {
    const result = await createAndStartCronTask({ ...config, images: [prepared, pasted, pasted] });
    const call = io.invoke.mock.calls[0][1];
    expect(call.config).toEqual(config);
    expect(call.imageRefs).toEqual(['pending/1.png', expect.any(String), expect.any(String)]);
    expect(call.imageRefs[1]).not.toBe(call.imageRefs[2]);
    expect(io.writeFile).toHaveBeenCalledTimes(2);
    for (const ref of call.imageRefs.slice(1)) {
        const path = '/test/.myagents/attachments/' + ref;
        expect(io.writeFile).toHaveBeenCalledWith(path, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { createNew: true });
        expect(path).toMatch(/\/attachments\/task-draft-[\w-]+\/[23]$/);
    }
    expect(io.remove).toHaveBeenCalledExactlyOnceWith('/test/.myagents/attachments/task-draft-' + call.imageRequestId, { recursive: true });
    expect(result.task.id).toBe('saved');
    expect(result.error).toBeTruthy();
});

it('does not publish a partial import and removes only its own temporary images', async () => {
    io.writeFile.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('disk full'));
    await expect(createAndStartCronTask({ ...config, images: [pasted, prepared, pasted] })).rejects.toThrow('disk full');
    expect(io.invoke).not.toHaveBeenCalled();
    expect(io.remove).toHaveBeenCalledExactlyOnceWith(io.mkdir.mock.calls[1][0], { recursive: true });
    expect(io.writeFile.mock.calls[1][0]).toBe(io.mkdir.mock.calls[1][0] + '/3');
});

it('retains the caller’s image if creation fails and can retry without any old references', async () => {
    io.invoke.mockRejectedValueOnce(new Error('missing image')).mockResolvedValueOnce([]);
    await expect(createAndStartCronTask({ ...config, images: [pasted] })).rejects.toThrow('missing image');
    expect(io.remove).toHaveBeenCalledExactlyOnceWith(io.mkdir.mock.calls[1][0], { recursive: true });
    await createAndStartCronTask({ ...config, images: [pasted] });
    expect(io.writeFile.mock.calls[0][0]).not.toBe(io.writeFile.mock.calls[1][0]);
});

it('does not remove a temporary folder it could not create exclusively', async () => {
    io.mkdir.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('exists'));
    await expect(createAndStartCronTask({ ...config, images: [pasted] })).rejects.toThrow('exists');
    expect(io.remove).not.toHaveBeenCalled();
    expect(io.writeFile).not.toHaveBeenCalled();
});

it('checks a lost receipt by submission ID without creating another Task', async () => {
    const task = { id: 'committed', status: 'running' };
    io.invoke.mockRejectedValueOnce('lost receipt').mockResolvedValueOnce([task]);
    expect(await createAndStartCronTask({ ...config, images: [prepared] })).toMatchObject({ task });
    const { imageRequestId } = io.invoke.mock.calls[0][1];
    expect(imageRequestId).toBeTruthy();
    expect(io.invoke).toHaveBeenCalledTimes(2);
    expect(io.invoke).toHaveBeenLastCalledWith('cmd_get_cron_tasks', { imageRequestId });
    expect(io.remove).not.toHaveBeenCalled();
});

it.each(['cancel', 'cancel and unmount', 'replace', 'unmount', 'stop failure'])('checks a late host receipt on %s without deleting a Task', async mode => {
    const receipt = Promise.withResolvers<unknown>();
    io.invoke.mockReturnValueOnce(receipt.promise);
    if (mode === 'stop failure') io.invoke.mockRejectedValueOnce('busy');
    const owner = { workspacePath: '/project', sessionId: 'session' };
    const onCancelFailure = vi.fn();
    const { result, unmount } = renderHook(() => useCronTask({ ...owner, onCancelFailure, materializeOwner: async () => owner }));
    const draft = { taskKind: 'cron' as const, prompt: 'old', intervalMinutes: 5,
        endConditions: { aiCanExit: true }, runMode: 'single_session' as const, notifyEnabled: false };
    act(() => { result.current.enableCronMode(draft); });
    let started!: Promise<boolean>;
    act(() => { started = result.current.startTask('old', [prepared]); });
    await waitFor(() => expect(io.invoke).toHaveBeenCalledOnce());
    if (mode === 'unmount') unmount();
    else if (mode === 'replace') act(() => { result.current.enableCronMode({ ...draft, prompt: 'new' }); });
    else act(() => result.current.disableCronMode());
    if (mode === 'cancel and unmount') unmount();
    await act(async () => {
        receipt.resolve({ task: { id: 'saved', status: 'running' } });
        expect(await started).toBe(false);
    });
    if (mode === 'replace') expect(result.current.state.config?.prompt).toBe('new');
    expect(io.invoke).toHaveBeenCalledTimes(mode === 'unmount' ? 1 : 2);
    if (mode !== 'unmount') expect(io.invoke).toHaveBeenLastCalledWith('cmd_stop_cron_task', expect.objectContaining({ taskId: 'saved' }));
    expect(onCancelFailure).toHaveBeenCalledTimes(mode === 'stop failure' ? 1 : 0);
});

it.each(['cancel', 'replace', 'unmount'])('skips the host command on %s during image staging', async mode => {
    const staged = Promise.withResolvers<void>();
    io.writeFile.mockReturnValueOnce(staged.promise);
    const owner = { workspacePath: '/project', sessionId: 'session' };
    const { result, unmount } = renderHook(() => useCronTask({ ...owner, materializeOwner: async () => owner }));
    act(() => {
        result.current.enableCronMode({
            taskKind: 'cron', prompt: 'work', intervalMinutes: 5, endConditions: { aiCanExit: true },
            runMode: 'single_session', notifyEnabled: false,
        });
    });
    let started!: Promise<boolean>;
    act(() => { started = result.current.startTask('work', [pasted]); });
    await waitFor(() => expect(io.writeFile).toHaveBeenCalledOnce());
    if (mode === 'cancel') act(() => result.current.disableCronMode());
    else if (mode === 'replace') act(() => { result.current.enableCronMode({
        taskKind: 'cron', prompt: 'new', intervalMinutes: 10, endConditions: { aiCanExit: true },
        runMode: 'single_session', notifyEnabled: false,
    }); });
    else unmount();
    await act(async () => {
        staged.resolve();
        expect(await started).toBe(false);
    });
    if (mode === 'replace') expect(result.current.state.config?.prompt).toBe('new');
    expect(io.remove).toHaveBeenCalledOnce();
    expect(io.invoke).not.toHaveBeenCalled();
});
