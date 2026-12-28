import { expect, it, vi } from 'vitest';
import { exportSessionAsMarkdown } from './sessionExport';

const { details, download } = vi.hoisted(() => ({ details: vi.fn(), download: vi.fn() }));
vi.mock('@/api/sessionClient', () => ({ getSessionDetails: details }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/utils/markdownExport', () => ({
    downloadMarkdown: download,
    localDateStr: () => '2026-01-01',
    sanitizeFileName: (name: string) => name,
    exportHeader: () => 'Header',
}));

it('distinguishes empty, unavailable and failed reads without downloading a blank file', async () => {
    details.mockResolvedValueOnce({ id: 's', messages: [] })
        .mockResolvedValueOnce({ id: 's', messages: [], transcriptRecovery: 'unavailable' })
        .mockResolvedValueOnce(null);
    expect(await exportSessionAsMarkdown('s')).toMatchObject({ empty: true });
    expect(await exportSessionAsMarkdown('s')).toEqual({ ok: false, message: 'app:sessionExport.unavailable' });
    expect(await exportSessionAsMarkdown('s')).toEqual({ ok: false, message: 'app:sessionExport.failed' });
    expect(download).not.toHaveBeenCalled();
});

it('labels a partial export and keeps its readable messages', async () => {
    details.mockResolvedValueOnce({ id: 's', title: 'Session', transcriptRecovery: 'incomplete', messages: [
        { role: 'user', timestamp: '2026-01-01', content: 'retained text' },
    ] });
    expect(await exportSessionAsMarkdown('s')).toMatchObject({ ok: true });
    expect(download.mock.calls[0][1]).toContain('app:sessionExport.partial');
    expect(download.mock.calls[0][1]).toContain('retained text');
});

it('includes live messages via the current Tab and rejects a different session', async () => {
    const live = { id: 's', title: 'Live', transcriptRecovery: 'incomplete',
        messages: [{ role: 'user', timestamp: '2026-01-01', content: 'unsaved message' }] };
    const apiGet = vi.fn().mockResolvedValueOnce({ session: live }).mockResolvedValueOnce({ session: { ...live, id: 'other' } });
    download.mockClear();
    expect(await exportSessionAsMarkdown('s', apiGet)).toMatchObject({ ok: true });
    expect(apiGet).toHaveBeenCalledWith('/sessions/s');
    expect(download.mock.calls[0][1]).toContain('unsaved message');
    expect(await exportSessionAsMarkdown('s', apiGet)).toMatchObject({ ok: false });
    expect(download).toHaveBeenCalledOnce();
});
