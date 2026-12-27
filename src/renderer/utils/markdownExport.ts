/**
 * Shared Markdown-export primitives.
 *
 * Two responsibilities, deliberately split so the formatting logic stays a
 * pure (unit-testable) core and the side-effecting download stays a thin shell:
 *
 *   - pure builders (`buildThinkingMarkdown` / `buildReplyMarkdown`) turn a
 *     piece of chat content into a Markdown document string;
 *   - `downloadMarkdown` saves to Downloads via the desktop host
 *     (same mechanism `sessionExport.ts` already uses for whole-session export).
 *
 * Reused by: ProcessRow (single thinking block), Message (single assistant
 * reply), and sessionExport (whole session). New per-content export entry
 * points MUST build on these helpers rather than re-implementing the blob /
 * <a>.click() dance, so file-name sanitization and the export header stay
 * consistent everywhere.
 */

import { invoke } from '@tauri-apps/api/core';
import { i18n } from '@/i18n';
import { isTauriEnvironment } from '@/utils/browserMock';

const pad2 = (n: number) => String(n).padStart(2, '0');

function exportText(key: string, options?: Record<string, unknown>): string {
    return String(i18n.t(`app:export.${key}`, options));
}

/** Local (not UTC) date string `YYYY-MM-DD`. Clock injectable for tests. */
export function localDateStr(now: Date = new Date()): string {
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/**
 * Strip characters that make a download file name invalid, and cap length, so
 * the result is always a usable name. Handles: path/reserved separators
 * (`/\:*?"<>|`), ASCII control chars, whitespace runs, and leading/trailing
 * dots (which produce hidden / `..`-like names). Falls back to `untitled` when
 * nothing survives. (Windows reserved device names like `CON` are not special-
 * cased: every caller prefixes a date, so a bare reserved name can't occur.)
 */
export function sanitizeFileName(name: string, maxLen = 60): string {
    const cleaned = name
        // eslint-disable-next-line no-control-regex -- intentionally stripping C0 control chars
        .replace(/[\x00-\x1f\x7f]/g, '')
        .replace(/[/\\:*?"<>|]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen)
        // A cut through an emoji must not break encodeURIComponent.
        .replace(/[\uD800-\uDBFF]$/, '')
        .replace(/^[.\s]+|[.\s]+$/g, '');
    return cleaned || 'untitled';
}

/** Provenance header prepended to every exported document. */
export function exportHeader(dateStr: string): string {
    return `<!-- Exported from MyAgents · ${dateStr} -->`;
}

/** Build a Markdown document for a single AI thinking block. Pure. */
export function buildThinkingMarkdown(thinking: string, now: Date = new Date()): string {
    return [
        exportHeader(localDateStr(now)),
        '<!-- AI 思考过程 / Chain of Thought -->',
        '',
        thinking.trim(),
        '',
    ].join('\n');
}

/** Build a Markdown document for a single assistant text reply. Pure. */
export function buildReplyMarkdown(text: string, now: Date = new Date()): string {
    return [
        exportHeader(localDateStr(now)),
        '',
        text.trim(),
        '',
    ].join('\n');
}

/** Return a toast message only after the host confirms the final path. */
export async function downloadMarkdown(fileName: string, content: string): Promise<string> {
    return downloadBlob(fileName, new Blob([content], { type: 'text/markdown;charset=utf-8' }));
}

/** Shared browser/Tauri download transport for generated documents. */
export async function downloadBlob(fileName: string, blob: Blob): Promise<string> {
    if (isTauriEnvironment()) {
        // Keep binary tables and long transcripts out of JSON. Do not fall back
        // to a second download if the write or its acknowledgement fails.
        const path = await invoke<string>('cmd_save_chat_export', await blob.arrayBuffer(), {
            headers: { 'x-export-name': encodeURIComponent(fileName) },
        });
        return exportText('downloadedPath', { path });
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    try {
        a.click();
    } finally {
        // The browser fetches the blob asynchronously.
        setTimeout(() => URL.revokeObjectURL(url), 0);
    }
    return exportText('downloadStarted', { fileName });
}
