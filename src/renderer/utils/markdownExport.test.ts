import { describe, it, expect, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { isTauriEnvironment } from '@/utils/browserMock';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: vi.fn() }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string, data: { path?: string; fileName?: string }) =>
    [key, data.path ?? data.fileName].join(' ') } }));

import {
    downloadMarkdown,
    downloadBlob,
    localDateStr,
    sanitizeFileName,
    exportHeader,
    buildThinkingMarkdown,
    buildReplyMarkdown,
} from './markdownExport';

// Fixed local-time clock: 2026-03-07 (single-digit month/day → tests zero-pad).
const FIXED = new Date(2026, 2, 7, 9, 5, 0);

describe('localDateStr', () => {
    it('formats local date with zero-padded month/day', () => {
        expect(localDateStr(FIXED)).toBe('2026-03-07');
    });
});

describe('sanitizeFileName', () => {
    it('replaces filesystem-unsafe characters with underscores', () => {
        expect(sanitizeFileName('a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j');
    });

    it('collapses whitespace and trims', () => {
        expect(sanitizeFileName('  hello   world  ')).toBe('hello world');
    });

    it('caps length to maxLen', () => {
        expect(sanitizeFileName('x'.repeat(100), 10)).toBe('x'.repeat(10));
    });

    it('falls back to untitled when nothing survives', () => {
        expect(sanitizeFileName('   ')).toBe('untitled');
        expect(sanitizeFileName('')).toBe('untitled');
    });

    it('strips ASCII control characters', () => {
        expect(sanitizeFileName('a\x00b\x1fc\x7f')).toBe('abc');
        expect(sanitizeFileName('\x01\x02\x03')).toBe('untitled');
    });

    it('trims leading/trailing dots so the name is not hidden or .. -like', () => {
        expect(sanitizeFileName('..hidden')).toBe('hidden');
        expect(sanitizeFileName('name...')).toBe('name');
        expect(sanitizeFileName('..')).toBe('untitled');
    });

    it('preserves unicode (non-latin) characters', () => {
        expect(sanitizeFileName('思考过程')).toBe('思考过程');
    });
});

describe('buildThinkingMarkdown', () => {
    it('wraps thinking with header + provenance and trims body', () => {
        const md = buildThinkingMarkdown('  reasoning text  ', FIXED);
        expect(md).toBe(
            [
                exportHeader('2026-03-07'),
                '<!-- AI 思考过程 / Chain of Thought -->',
                '',
                'reasoning text',
                '',
            ].join('\n'),
        );
    });

    it('preserves internal markdown structure', () => {
        const md = buildThinkingMarkdown('# Title\n\n- a\n- b', FIXED);
        expect(md).toContain('# Title\n\n- a\n- b');
    });
});

describe('buildReplyMarkdown', () => {
    it('wraps reply with header and trims body', () => {
        const md = buildReplyMarkdown('  hello  ', FIXED);
        expect(md).toBe([exportHeader('2026-03-07'), '', 'hello', ''].join('\n'));
    });
});

describe('desktop export', () => {
    it('uses the actual returned path and sends the original bytes with a safe Unicode header', async () => {
        vi.mocked(isTauriEnvironment).mockReturnValue(true);
        const path = '/Downloads/2026-03-07_回复 (1).md';
        vi.mocked(invoke).mockResolvedValueOnce(path);
        const name = '2026-03-07_回复.md';
        const text = '1. 样本 🦄';
        expect(await downloadMarkdown(name, text)).toBe('app:export.downloadedPath ' + path);
        expect(invoke).toHaveBeenCalledWith('cmd_save_chat_export', new TextEncoder().encode(text).buffer,
            { headers: { 'x-export-name': encodeURIComponent(name) } });
        expect(sanitizeFileName('a🦄', 2)).toBe('a');
    });

    it('propagates a failed desktop write instead of reporting success or dispatching another download', async () => {
        vi.mocked(isTauriEnvironment).mockReturnValue(true);
        vi.mocked(invoke).mockRejectedValueOnce(new Error('disk full'));
        await expect(downloadBlob('2026-03-07-table.xlsx', new Blob([new Uint8Array([255, 0])])))
            .rejects.toThrow('disk full');
    });
});
