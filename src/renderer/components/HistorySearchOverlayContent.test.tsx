import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    window: vi.fn(),
    searchSessions: vi.fn(),
    searchSessionPage: vi.fn(),
    closeSessionSearch: vi.fn(),
    deleteSession: vi.fn(),
    getSessionUserTags: vi.fn(),
    mutateSessionUserTagAssignment: vi.fn(),
    deletedIds: new Set<string>(),
    toast: {
        success: vi.fn(),
        error: vi.fn(),
        warning: vi.fn(),
    },
}));

vi.mock('@/api/apiFetch', async (original) => ({
    ...await original<typeof import('@/api/apiFetch')>(),
    apiPostJson: mocks.window,
}));

vi.mock('@/api/sessionClient', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/api/sessionClient')>(),
    getSessionUserTags: mocks.getSessionUserTags,
    getSessionStats: vi.fn(async () => null),
    mutateSessionUserTagAssignment: mocks.mutateSessionUserTagAssignment,
}));

vi.mock('@/api/searchClient', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/api/searchClient')>();
    return { ...actual, searchSessions: mocks.searchSessions, searchSessionPage: mocks.searchSessionPage, closeSessionSearch: mocks.closeSessionSearch };
});

vi.mock('@/hooks/useTaskCenterData', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/hooks/useTaskCenterData')>(),
    isSessionDeleted: (id: string) => mocks.deletedIds.has(id),
}));

vi.mock('@/components/Toast', () => ({
    useToast: () => mocks.toast,
}));

vi.mock('@/context/SessionDeletionContext', () => ({
    useSessionDeletion: () => mocks.deleteSession,
}));

vi.mock('react-virtuoso', () => ({
    Virtuoso: ({
        data,
        itemContent,
    }: {
        data: unknown[];
        itemContent: (index: number, item: unknown) => React.ReactNode;
    }) => <>{data.map((item, index) => <div key={index}>{itemContent(index, item)}</div>)}</>,
}));

import type { SessionMetadata } from '@/api/sessionClient';
import type { Project } from '@/config/types';
import type { TaskCenterData } from '@/hooks/useTaskCenterData';
import { i18n } from '@/i18n';

import HistorySearchOverlayContent from './HistorySearchOverlayContent';

const session: SessionMetadata = {
    id: '642ea003-5219-4af7-a812-a9812d6e79de',
    agentDir: '/workspace',
    title: 'Shared menu session',
    createdAt: '2026-07-20T00:00:00.000Z',
    lastActiveAt: '2026-07-20T00:00:00.000Z',
};

const project: Project = {
    id: 'project-1',
    name: 'Workspace',
    path: '/workspace',
    providerId: null,
    permissionMode: null,
};

function taskCenterData(overrides: Partial<TaskCenterData> = {}): TaskCenterData {
    return {
        sessions: [session],
        deleteProtectedSessionIds: new Set(),
        sessionTagsMap: new Map(),
        isSessionsLoading: false,
        actions: {
            deleteSession: vi.fn(async () => ({ deleted: true as const })),
            setSessionFavorite: vi.fn(async () => true),
            beginSessionMetadataMutation: vi.fn(() => 1),
            applySessionMetadata: vi.fn(() => true),
            refreshSessions: vi.fn(),
        },
        ...overrides,
    } as TaskCenterData;
}

function renderOverlay() {
    return render(
        <HistorySearchOverlayContent
            projects={[project]}
            taskCenterData={taskCenterData()}
            onClose={vi.fn()}
            onOpenSession={vi.fn()}
            onRenameSession={vi.fn(async () => null)}
        />,
    );
}

function enterSearchMode() {
    return screen.getByPlaceholderText(i18n.t('app:historyOverlay.searchPlaceholder'));
}

function expectSharedSessionMenu() {
    const menu = document.querySelector<HTMLElement>('.session-context-menu');
    expect(menu).not.toBeNull();
    expect(within(menu!).getAllByRole('button').map(button => button.textContent)).toEqual([
        i18n.t('launcher:rightRail.copySessionId'),
        i18n.t('launcher:rightRail.rename'),
        i18n.t('launcher:rightRail.favorite'),
        i18n.t('common:sessionTags.addTag'),
        i18n.t('launcher:rightRail.viewStats'),
        i18n.t('launcher:rightRail.delete'),
    ]);
}

describe('HistorySearchOverlayContent', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        mocks.deletedIds.clear();
        mocks.window.mockResolvedValue({sessionId:session.id,version:'a',rows:[]});
        mocks.getSessionUserTags.mockResolvedValue([{ name: 'Alpha', count: 1 }]);
        mocks.closeSessionSearch.mockResolvedValue(undefined);
        mocks.searchSessions.mockResolvedValue({ queryId: 'query', nextCursor: null, removedSessionIds: [], hits: [], totalCount: 0, queryTimeMs: 1 });
        await i18n.changeLanguage('zh-CN');
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: vi.fn().mockResolvedValue(undefined) },
        });
    });

    it('uses shared tips for message actions and a secondary button for quoting the session', async () => {
        const accept = vi.fn(() => true);
        const onClose = vi.fn();
        mocks.window.mockResolvedValue({
            sessionId: session.id, version: 'a',
            rows: [{ id: 'm', start: 0, role: 'assistant', text: 'Preview', fingerprint: 'm1' }],
        });
        render(<HistorySearchOverlayContent projects={[project]} taskCenterData={taskCenterData()}
            picker={{ accept }} onClose={onClose} onOpenSession={vi.fn()} onRenameSession={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: session.title }));
        const quote = await screen.findByRole('button', { name: '引用整个对话' });
        expect(quote).toHaveClass('action-button');
        for (const name of ['复制原文', '引用这条消息']) {
            const action = screen.getByRole('button', { name });
            expect(action).not.toHaveAttribute('title');
            fireEvent.mouseEnter(action);
            expect(screen.getByRole('tooltip')).toHaveTextContent(name);
            fireEvent.mouseLeave(action);
            expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        }
        fireEvent.click(quote);
        await waitFor(() => expect(accept).toHaveBeenCalledWith({
            sessionId: session.id, kind: 'session', title: session.title,
        }));
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('groups recent history once per period and shows distinct plain-text previews', () => {
        const daysAgo = (days: number) => {
            const date = new Date();
            date.setDate(date.getDate() - days);
            return date.toISOString();
        };
        const data = taskCenterData({ sessions: [
            { ...session, id: 'old', title: '导出', lastActiveAt: daysAgo(10), lastMessagePreview: '<system-reminder>internal' },
            { ...session, id: 'recent', title: '设置', lastActiveAt: daysAgo(3), lastMessagePreview: '**设置**', lastTurnPreview: '查看[说明](https://example.org)' },
            { ...session, id: 'second', title: '模型', lastActiveAt: daysAgo(5), lastMessagePreview: '使用 **GPT-6**' },
        ] });
        render(<HistorySearchOverlayContent projects={[project]} taskCenterData={data}
            onClose={vi.fn()} onOpenSession={vi.fn()} onRenameSession={vi.fn()} />);
        expect(screen.getAllByRole('heading', { level: 3 }).map(el => el.textContent)).toEqual(['过去 7 天', '更早']);
        expect(screen.getByRole('button', { name: '设置' })).toHaveTextContent('查看说明');
        expect(screen.getByRole('button', { name: '模型' })).toHaveTextContent('使用 GPT-6');
        expect(screen.getByRole('button', { name: '导出' }).querySelector('.history-summary')).toBeNull();
    });

    it('keeps favorite actions labelled and independent of the preview', async () => {
        const data = taskCenterData({ sessions: [{ ...session, favorite: true }] });
        render(<HistorySearchOverlayContent projects={[project]} taskCenterData={data}
            onClose={vi.fn()} onOpenSession={vi.fn()} onRenameSession={vi.fn()} />);
        const star = screen.getByRole('button', { name: '取消收藏', pressed: true });
        fireEvent.focus(star);
        expect(await screen.findByRole('tooltip')).toHaveTextContent('取消收藏');
        fireEvent.click(star);
        expect(data.actions.setSessionFavorite).toHaveBeenCalledWith(session.id, false);
        expect(screen.getByRole('button', { name: session.title })).toHaveAttribute('aria-pressed', 'false');
        expect(mocks.window).not.toHaveBeenCalled();
    });

    it('keeps a stable search field, previews a single click and opens only on double click', async () => {
        const onOpenSession = vi.fn();
        render(<HistorySearchOverlayContent projects={[project]} taskCenterData={taskCenterData()}
            onClose={vi.fn()} onOpenSession={onOpenSession} onRenameSession={vi.fn()} />);
        const field=enterSearchMode();
        const toolbar = field.closest('header');
        const inputSlot = field.closest('[data-history-search-bar]');
        expect(toolbar?.firstElementChild).toHaveClass('history-controls');
        expect(toolbar?.firstElementChild?.nextElementSibling).toBe(inputSlot);
        expect(toolbar?.lastElementChild).toHaveClass('history-close');
        const row=screen.getByRole('button',{name: session.title});
        expect(row.querySelector('.history-heading')?.firstElementChild).toHaveTextContent(session.title);
        expect(row.querySelector('.history-meta')).toHaveTextContent('Workspace');
        expect(row.querySelector('.history-meta time')).toBeInTheDocument();
        expect(mocks.window).not.toHaveBeenCalled();
        fireEvent.click(row);
        expect(onOpenSession).not.toHaveBeenCalled();
        expect(row).toHaveAttribute('aria-pressed','true');
        expect(row).toHaveFocus();
        await waitFor(()=>expect(mocks.window).toHaveBeenCalledOnce());
        fireEvent.doubleClick(row);
        expect(onOpenSession).toHaveBeenCalledWith(session, project, expect.objectContaining({sessionId:session.id}), expect.any(Function));
        fireEvent.change(field,{target:{value:'missing'}});
        expect(enterSearchMode()).toBe(field);
        expect(toolbar?.firstElementChild?.nextElementSibling).toBe(inputSlot);
        expect(inputSlot).toContainElement(field);
        expect(row).not.toBeInTheDocument();
        expect(mocks.window).toHaveBeenCalledTimes(2);
        expect(mocks.window.mock.calls[1][1]).toMatchObject({sessionId:session.id,release:true,version:'a'});
    });

    it('keeps the keyboard in the narrow preview after hiding the list', async () => {
        vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
        try {
            const onOpenSession = vi.fn();
            render(<HistorySearchOverlayContent projects={[project]} taskCenterData={taskCenterData()}
                onClose={vi.fn()} onOpenSession={onOpenSession} onRenameSession={vi.fn()} />);
            const field = enterSearchMode();
            field.focus();
            fireEvent.keyDown(field, { key: 'ArrowDown' });
            const row = screen.getByRole('button', { name: session.title });
            await waitFor(() => expect(row).toHaveFocus());
            fireEvent.keyDown(row, { key: 'Enter' });
            expect(field).toHaveFocus();
            expect(onOpenSession).not.toHaveBeenCalled();
            fireEvent.keyDown(field, { key: 'Enter' });
            expect(onOpenSession).toHaveBeenCalledOnce();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('skips IME navigation, previews on arrows and opens the focused item on Enter', async () => {
        const onOpenSession = vi.fn();
        render(<HistorySearchOverlayContent projects={[project]} taskCenterData={taskCenterData()}
            onClose={vi.fn()} onOpenSession={onOpenSession} onRenameSession={vi.fn()} />);
        const field=enterSearchMode();
        field.focus();
        fireEvent.keyDown(field,{key:'ArrowDown',isComposing:true});
        const item=screen.getByRole('button',{name:session.title});
        expect(item).toHaveAttribute('aria-pressed','false');
        fireEvent.keyDown(field,{key:'ArrowDown'});
        await waitFor(()=>expect(item).toHaveFocus());
        expect(onOpenSession).not.toHaveBeenCalled();
        fireEvent.keyDown(item,{key:'Enter'});
        expect(onOpenSession).toHaveBeenCalledOnce();
    });

    it('uses the launcher rows and scopes duplicate workspace names by id in browse and search', async () => {
        const first = { ...project, path: '/Users/example/one/demo', displayName: 'Demo' };
        const second = { ...first, id: 'second', path: '/Users/example/two/demo', icon: 'companion-star' };
        const other = { ...session, id: 'other', projectId: second.id, title: 'Other conversation' };
        const data = taskCenterData({ sessions: [{ ...session, projectId: first.id }, other] });
        const onClose = vi.fn();
        render(<HistorySearchOverlayContent projects={[first, second]} taskCenterData={data}
            onClose={onClose} onOpenSession={vi.fn()} onRenameSession={vi.fn()} />);
        const all = String(i18n.t('app:historyOverlay.allWorkspaces'));
        const trigger = screen.getByRole('button', { name: all });
        fireEvent.click(trigger);
        expect(screen.queryByText(i18n.t('launcher:workspaceSelector.title'))).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Demo.*~\/one\/demo/ })).toBeInTheDocument();
        const row = screen.getByRole('button', { name: /Demo.*~\/two\/demo/ });
        await waitFor(() => expect(row).toBeVisible());
        expect(row.querySelector('img, [data-workspace-icon]')).toBeInTheDocument();
        row.focus();
        fireEvent.keyDown(row, { key: 'Enter' });
        expect(trigger).toHaveFocus();
        expect(trigger).toHaveTextContent('Demo');
        expect(trigger).not.toHaveTextContent('/two/');
        expect(screen.queryByText('~/two/demo')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: session.title })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: other.title })).toBeInTheDocument();

        const field = enterSearchMode();
        fireEvent.change(field, { target: { value: 'needle' } });
        await waitFor(() => expect(mocks.searchSessions).toHaveBeenCalledWith(expect.objectContaining({
            filters: expect.objectContaining({ projectId: second.id }),
        })));
        fireEvent.click(trigger);
        fireEvent.keyDown(screen.getByRole('button', { name: /Demo.*~\/two\/demo/ }), { key: 'Escape' });
        expect(onClose).not.toHaveBeenCalled();
        expect(trigger).toHaveFocus();
        expect(field).toHaveValue('needle');
        fireEvent.click(trigger);
        fireEvent.click(screen.getByRole('button', { name: all }));
        expect(trigger).toHaveTextContent(all);
        fireEvent.change(field, { target: { value: '' } });
        expect(screen.getByRole('button', { name: session.title })).toBeInTheDocument();
    });

    it('does not attribute a legacy path to a replacement workspace when an archived one shares it', () => {
        const onOpenSession = vi.fn();
        const archived = { ...project, id: 'old', archivedAt: '2025-01-01' };
        render(<HistorySearchOverlayContent projects={[project]} workspaceCatalog={[archived, project]}
            taskCenterData={taskCenterData()} onClose={vi.fn()} onOpenSession={onOpenSession} onRenameSession={vi.fn()} />);
        const field = enterSearchMode();
        fireEvent.change(field, { target: { value: `SessionID: ${session.id}` } });
        fireEvent.keyDown(field, { key: 'Enter' });
        expect(onOpenSession).toHaveBeenCalledWith(session, undefined, expect.objectContaining({ sessionId: session.id }), expect.any(Function));
    });

    it.each([['speaker', 'ai'], ['recent', 'relevant']])('keeps Escape in history after choosing %s', async (triggerKey, optionKey) => {
        const onClose = vi.fn();
        render(<HistorySearchOverlayContent projects={[project]} taskCenterData={taskCenterData()}
            onClose={onClose} onOpenSession={vi.fn()} onRenameSession={vi.fn()} />);
        const field = enterSearchMode();
        fireEvent.change(field, { target: { value: 'needle' } });
        const trigger = await screen.findByRole('button', { name: String(i18n.t('app:historyOverlay.' + triggerKey)) });
        fireEvent.click(trigger);
        const option = screen.getByRole('button', { name: String(i18n.t('app:historyOverlay.' + optionKey)) });
        option.focus();
        fireEvent.click(option);
        expect(trigger).toHaveFocus();
        fireEvent.keyDown(trigger, { key: 'Escape' });
        expect(field).toHaveFocus();
        expect(field).toHaveValue('');
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.keyDown(field, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('keeps Escape inside history when a WebKit click leaves focus on the document', () => {
        renderOverlay();
        const field = enterSearchMode();
        fireEvent.change(field, { target: { value: 'needle' } });
        const filter = screen.getByRole('button', { name: String(i18n.t('app:historyOverlay.filters.favorite')) });
        for (let click = 0; click < 2; click++) {
            field.blur();
            fireEvent.click(filter);
            expect(field).toHaveFocus();
        }
        fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
        expect(field).toHaveValue('');
        expect(field).toHaveFocus();
    });

    it('keeps keyboard control when navigation replaces the focused hit button', async () => {
        const hit = { session, sessionId: session.id, title: session.title, agentDir: session.agentDir,
            score: 1, matchType: 'content', snippet: 'Shared', snippetHighlights: [], titleHighlights: [],
            matchedRole: 'user', lastActiveAt: session.lastActiveAt, source: 'desktop', turnCount: 2, occurrenceCount: 2 };
        const page = { queryId: 'query', nextCursor: null, totalCount: 1, queryTimeMs: 1, removedSessionIds: [] };
        mocks.searchSessions.mockResolvedValue({ ...page, hits: [{ ...hit, messageId: 'new' }] });
        mocks.searchSessionPage.mockImplementation(async ({ cursor }) => ({
            ...page, hits: [{ ...hit, messageId: cursor === 0 ? 'new' : 'old' }],
        }));
        renderOverlay();
        const field = enterSearchMode();
        fireEvent.change(field, { target: { value: 'Shared' } });
        const row = await screen.findByRole('button', { name: session.title });
        fireEvent.click(row);
        const next = await screen.findByRole('button', { name: '下一处' });
        next.focus();
        fireEvent.click(next);
        expect(next).not.toBeInTheDocument();
        expect(field).toHaveFocus();
        fireEvent.keyDown(field, { key: 'Escape' });
        expect(field).toHaveValue('');
    });

    it.each(['viewStats', 'delete', 'rename'])('returns focus from %s without exiting history', async action => {
        renderOverlay();
        const field = enterSearchMode();
        fireEvent.change(field, { target: { value: 'SessionID: ' + session.id } });
        const row = screen.getByRole('button', { name: session.title });
        fireEvent.contextMenu(row);
        fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.' + action)) }));
        if (action === 'delete') fireEvent.keyDown(document, { key: 'Tab' });
        if (action === 'viewStats') {
            const [top, bottom] = screen.getAllByRole('button', { name: '关闭' });
            expect(top).toHaveFocus();
            fireEvent.keyDown(top, { key: 'Tab', shiftKey: true });
            expect(bottom).toHaveFocus();
            fireEvent.keyDown(bottom, { key: 'Tab' });
            expect(top).toHaveFocus();
        }
        fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
        await waitFor(() => expect(row).toHaveFocus());
        expect(field).toHaveValue('SessionID: ' + session.id);
        expect(mocks.deleteSession).not.toHaveBeenCalled();
        fireEvent.keyDown(row, { key: 'Escape' });
        expect(field).toHaveValue('');
    });

    it('returns focus to search when the focused favorite disappears', () => {
        const view = (favorite: boolean) => <HistorySearchOverlayContent projects={[project]}
            taskCenterData={taskCenterData({ sessions: [{ ...session, favorite }] })} onClose={vi.fn()}
            onOpenSession={vi.fn()} onRenameSession={vi.fn()} />;
        const { rerender } = render(view(true));
        fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:historyOverlay.filters.favorite')) }));
        const star = screen.getByRole('button', { name: String(i18n.t('app:historyOverlay.unfavorite')) });
        star.focus();
        fireEvent.click(star);
        rerender(view(false));
        expect(star).not.toBeInTheDocument();
        expect(enterSearchMode()).toHaveFocus();
    });

    it('supersedes a slow open when the search changes or a child menu opens', async () => {
        const finishes: Array<(ok: boolean) => void> = [];
        const onOpenSession = vi.fn((..._args: unknown[]) => new Promise<boolean>(resolve => finishes.push(resolve)));
        render(<HistorySearchOverlayContent projects={[project]} taskCenterData={taskCenterData()}
            onClose={vi.fn()} onOpenSession={onOpenSession} onRenameSession={vi.fn()} />);
        const field = enterSearchMode();
        fireEvent.change(field, { target: { value: `SessionID: ${session.id}` } });
        fireEvent.keyDown(field, { key: 'Enter' });
        fireEvent.keyDown(field, { key: 'Enter' });
        expect(onOpenSession).toHaveBeenCalledOnce();
        fireEvent.change(field, { target: { value: '' } });
        const row = screen.getByRole('button', { name: session.title });
        fireEvent.doubleClick(row);
        expect(onOpenSession).toHaveBeenCalledTimes(2);
        const current = (i: number) => (onOpenSession.mock.calls[i][3] as () => boolean)();
        expect(current(0)).toBe(false);
        expect(current(1)).toBe(true);
        finishes[0](false);
        await onOpenSession.mock.results[0].value;
        fireEvent.doubleClick(row);
        expect(onOpenSession).toHaveBeenCalledTimes(2);
        fireEvent.contextMenu(row);
        expect(current(1)).toBe(false);
        finishes[1](false);
        await onOpenSession.mock.results[1].value;
        expect(mocks.toast.error).not.toHaveBeenCalled();
    });

    it('opens an exact ID without searching and handles Escape in order', () => {
        const onOpenSession = vi.fn(), onClose=vi.fn();
        render(<HistorySearchOverlayContent projects={[project]} taskCenterData={taskCenterData()}
            onClose={onClose} onOpenSession={onOpenSession} onRenameSession={vi.fn()} />);
        const field=enterSearchMode();
        fireEvent.change(field,{target:{value: `SessionID: ${session.id}`}});
        fireEvent.keyDown(field,{key:'Enter'});
        expect(onOpenSession).toHaveBeenCalledWith(session,project,expect.objectContaining({sessionId:session.id}), expect.any(Function));
        expect(mocks.searchSessions).not.toHaveBeenCalled();
        fireEvent.keyDown(field,{key:'Escape'});
        expect(field).toHaveValue('');
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.keyDown(field,{key:'Escape'});
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('restores a selected occurrence only after the search is ready and cannot open the wrong round', async () => {
        const base = {session, sessionId: session.id,title: session.title,agentDir:session.agentDir,
            score:1,matchType:'content',snippet:'Shared message',snippetHighlights:[[0,6]],titleHighlights:[],
            matchedRole:'user',lastActiveAt:session.lastActiveAt,source:'desktop',turnCount:7};
        const page = {queryId:'query',nextCursor:null,totalCount:1,queryTimeMs:1,removedSessionIds:[]};
        mocks.searchSessions.mockResolvedValue({...page,hits:[{...base,messageId:'recent'}]});
        let resolve!: (result:unknown)=>void;
        mocks.searchSessionPage.mockReturnValueOnce(new Promise(done=>{resolve=done;}));
        const open=vi.fn();
        render(<HistorySearchOverlayContent projects={[project]} taskCenterData={taskCenterData()}
            restore={{sessionId:session.id,messageId:'earlier',occurrence:1,query:'Shared',tag:null,scrollTop:240,
                filters:{allVisible:true,favorite:false,relevant:false}}}
            onOpenSession={open} onClose={vi.fn()} onRenameSession={vi.fn()}/>);
        await waitFor(()=>expect(mocks.searchSessionPage).toHaveBeenCalledWith(expect.objectContaining({sessionId:session.id,cursor:1})));
        const row = screen.getByRole('button',{name:session.title});
        expect(row).toHaveAttribute('aria-pressed','true');
        fireEvent.keyDown(row,{key:'Enter'});
        expect(open).not.toHaveBeenCalled();
        resolve({...page,hits:[{...base,messageId:'earlier',occurrenceCount:2}]});
        await waitFor(()=>expect(mocks.window).toHaveBeenCalledWith('/api/session/history-window',expect.objectContaining({around:'earlier'})));
        fireEvent.keyDown(row,{key:'Enter'});
        expect(open).toHaveBeenCalledWith(session,project,expect.objectContaining({messageId:'earlier'}), expect.any(Function));
    });

    it('keeps search offsets in the original snippet even when the browse preview strips Markdown', async () => {
        const hit = { session, sessionId: session.id, title: session.title, agentDir: session.agentDir,
            score: 1, matchType: 'content', snippet: '**结果** 目标', snippetHighlights: [[7, 9]], titleHighlights: [],
            matchedRole: 'user', lastActiveAt: session.lastActiveAt, source: 'desktop', turnCount: 1 };
        mocks.searchSessions.mockResolvedValue({ queryId: 'highlight', nextCursor: null, removedSessionIds: [],
            hits: [hit], totalCount: 1, queryTimeMs: 1 });
        renderOverlay();
        fireEvent.change(enterSearchMode(), { target: { value: '目标' } });
        expect(await screen.findByText('目标', { selector: 'mark' })).toBeInTheDocument();
    });

    it('keeps title highlight offsets when the title exceeds the compact sidebar length', async () => {
        const title = 'Shared ' + 'long title '.repeat(6).trim();
        const hit = { session: { ...session, title }, sessionId: session.id, title, agentDir: session.agentDir,
            score: 1, matchType: 'title', snippet: null, snippetHighlights: [], titleHighlights: [[0, 6]],
            matchedRole: null, lastActiveAt: session.lastActiveAt, source: 'desktop', turnCount: 1 };
        mocks.searchSessions.mockResolvedValue({ queryId: 'long', nextCursor: null, removedSessionIds: [],
            hits: [hit], totalCount: 1, queryTimeMs: 1 });
        render(<HistorySearchOverlayContent projects={[project]} taskCenterData={taskCenterData()}
            onClose={vi.fn()} onOpenSession={vi.fn()} onRenameSession={vi.fn()} />);
        fireEvent.change(enterSearchMode(), { target: { value: 'Shared' } });
        const item = await screen.findByRole('button', { name: title });
        expect(item.querySelector('.history-keyword')).toHaveTextContent('Shared');
    });

    it('renders a complete search page before the global metadata projection has loaded', async () => {
        const hit = { session, sessionId: session.id, title: session.title, agentDir: session.agentDir,
            score: 1, matchType: 'title', snippet: null, snippetHighlights: [], titleHighlights: [],
            matchedRole: null, lastActiveAt: session.lastActiveAt, source: 'desktop', turnCount: 1 };
        mocks.searchSessions.mockResolvedValue({ queryId: 'cold', nextCursor: null, removedSessionIds: [],
            hits: [hit], totalCount: 1, queryTimeMs: 1 });
        const onOpenSession = vi.fn();
        render(<HistorySearchOverlayContent projects={[project]}
            taskCenterData={taskCenterData({ sessions: [], isSessionsLoading: true })}
            onClose={vi.fn()} onOpenSession={onOpenSession} onRenameSession={vi.fn()} />);
        fireEvent.change(enterSearchMode(), { target: { value: 'Shared' } });
        const row=await screen.findByRole('button',{name:session.title});
        expect(mocks.window).not.toHaveBeenCalled();
        fireEvent.doubleClick(row);
        expect(onOpenSession).toHaveBeenCalledWith(session, project, expect.objectContaining({query:'Shared'}), expect.any(Function));
    });

    it('does not resurrect a deleted final-page result when the store prunes its tombstone', async () => {
        const hit = { session, sessionId: session.id, title: session.title, agentDir: session.agentDir,
            score: 1, matchType: 'title', snippet: null, snippetHighlights: [], titleHighlights: [],
            matchedRole: null, lastActiveAt: session.lastActiveAt, source: 'desktop', turnCount: 1 };
        mocks.searchSessions.mockResolvedValue({ queryId: 'final', nextCursor: null, removedSessionIds: [],
            hits: [hit], totalCount: 1, queryTimeMs: 1 });
        const view = (sessions: SessionMetadata[]) => <HistorySearchOverlayContent projects={[project]}
            taskCenterData={taskCenterData({ sessions })} onClose={vi.fn()}
            onOpenSession={vi.fn()} onRenameSession={vi.fn()} />;
        const { rerender } = render(view([session]));
        fireEvent.change(enterSearchMode(), { target: { value: 'Shared' } });
        expect(await screen.findByText(session.title!)).toBeInTheDocument();
        mocks.deletedIds.add(session.id);
        rerender(view([]));
        await waitFor(() => expect(screen.queryByText(session.title!)).not.toBeInTheDocument());
        mocks.deletedIds.clear();
        rerender(view([]));
        expect(screen.queryByText(session.title!)).not.toBeInTheDocument();
        expect(mocks.searchSessions).toHaveBeenCalledOnce();
    });

    it('uses the shared sidebar menu and suppresses text selection in the browse list', async () => {
        renderOverlay();

        const row = screen.getByText(session.title).closest<HTMLElement>('[data-history-session-row]')!;
        expect(row).toHaveClass('select-none');

        const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 });
        fireEvent(row, mouseDown);
        expect(mouseDown.defaultPrevented).toBe(true);

        const contextMenu = new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: 120,
            clientY: 90,
        });
        fireEvent(row, contextMenu);
        expect(contextMenu.defaultPrevented).toBe(true);
        expectSharedSessionMenu();

        fireEvent.click(screen.getByRole('button', { name: i18n.t('launcher:rightRail.copySessionId') }));
        await waitFor(() => {
            expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`SessionID: ${session.id}`);
            expect(mocks.toast.success).toHaveBeenCalledWith(i18n.t('launcher:rightRail.copySessionIdSuccess'));
        });
    });

    it('uses the newly right-clicked session when switching an open Tag picker', async () => {
        const secondSession = { ...session, id: 'session-b', title: 'Second session' };
        mocks.mutateSessionUserTagAssignment.mockResolvedValue({
            action: 'updated', affectedSessionCount: 1, tags: [{ name: 'Alpha', count: 2 }],
            session: { ...session, userTags: ['Alpha'] },
        });
        render(<HistorySearchOverlayContent projects={[project]}
            taskCenterData={taskCenterData({ sessions: [session, secondSession] })}
            onClose={vi.fn()} onOpenSession={vi.fn()} onRenameSession={vi.fn(async () => null)} />);
        fireEvent.contextMenu(screen.getByText(session.title).closest('[data-history-session-row]')!);
        fireEvent.click(screen.getByRole('button', { name: i18n.t('common:sessionTags.addTag') }));
        fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: /Alpha/ }));
        await waitFor(() => expect(screen.getByRole('menuitemcheckbox', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'true'));

        fireEvent.contextMenu(screen.getByText(secondSession.title).closest('[data-history-session-row]')!);
        if (!screen.queryByRole('menuitemcheckbox', { name: /Alpha/ })) {
            fireEvent.click(screen.getByRole('button', { name: i18n.t('common:sessionTags.addTag') }));
        }
        const tag = await screen.findByRole('menuitemcheckbox', { name: /Alpha/ });
        expect(tag).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(tag);
        await waitFor(() => expect(mocks.mutateSessionUserTagAssignment).toHaveBeenLastCalledWith(
            secondSession.id, { kind: 'add', name: 'Alpha' },
        ));
    });

    it('keeps an open history menu synchronized with the live Session collection', async () => {
        mocks.getSessionUserTags.mockResolvedValue([{ name: 'Alpha', count: 1 }, { name: 'Beta', count: 1 }]);
        const view = (current: SessionMetadata) => <HistorySearchOverlayContent projects={[project]}
            taskCenterData={taskCenterData({ sessions: [current] })} onClose={vi.fn()}
            onOpenSession={vi.fn()} onRenameSession={vi.fn()} />;
        const { rerender } = render(view({ ...session, userTags: ['Alpha'] }));
        fireEvent.contextMenu(screen.getByText(session.title).closest('[data-history-session-row]')!);
        fireEvent.click(screen.getByRole('button', { name: i18n.t('common:sessionTags.addTag') }));
        expect(await screen.findByRole('menuitemcheckbox', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'true');
        rerender(view({ ...session, userTags: ['Beta'] }));
        expect(screen.getByRole('menuitemcheckbox', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'false');
        expect(screen.getByRole('menuitemcheckbox', { name: /Beta/ })).toHaveAttribute('aria-checked', 'true');
    });

    it('uses the current search-hit metadata for a full-text result menu', async () => {
        mocks.getSessionUserTags.mockResolvedValue([{ name: 'Alpha', count: 1 }, { name: 'Beta', count: 1 }]);
        const hitSession = { ...session, userTags: ['Beta'] };
        const hit = { session: hitSession, sessionId: session.id, title: session.title, agentDir: session.agentDir,
            score: 1, matchType: 'title', snippet: null, snippetHighlights: [], titleHighlights: [],
            matchedRole: null, lastActiveAt: session.lastActiveAt, source: 'desktop', turnCount: 1 };
        mocks.searchSessions.mockResolvedValue({ queryId: 'tags-search', nextCursor: null, removedSessionIds: [], hits: [hit], totalCount: 1, queryTimeMs: 1 });
        render(<HistorySearchOverlayContent projects={[project]}
            taskCenterData={taskCenterData({ sessions: [{ ...session, userTags: ['Alpha'] }] })}
            onClose={vi.fn()} onOpenSession={vi.fn()} onRenameSession={vi.fn()} />);
        fireEvent.change(enterSearchMode(), { target: { value: 'Shared' } });
        const title = await screen.findByText(session.title);
        fireEvent.contextMenu(title.closest('[data-history-search-session-row]')!);
        fireEvent.click(screen.getByRole('button', { name: i18n.t('common:sessionTags.addTag') }));
        expect(await screen.findByRole('menuitemcheckbox', { name: /Beta/ })).toHaveAttribute('aria-checked', 'true');
        expect(screen.getByRole('menuitemcheckbox', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'false');
    });

    it('routes browse deletion through the App owner and explains a live owner refusal', async () => {
        mocks.deleteSession.mockResolvedValue({ deleted: false, reason: 'in-use' });
        renderOverlay();

        const row = screen.getByText(session.title).closest<HTMLElement>('[data-history-session-row]')!;
        fireEvent.contextMenu(row, { clientX: 120, clientY: 90 });
        const menu = document.querySelector<HTMLElement>('.session-context-menu')!;
        fireEvent.click(within(menu).getByRole('button', { name: i18n.t('launcher:rightRail.delete') }));
        const confirm = screen.getByText(i18n.t('app:historyOverlay.deleteTitle'))
            .closest<HTMLElement>('.glass-panel')!;
        fireEvent.click(within(confirm).getByRole('button', { name: i18n.t('app:historyOverlay.delete') }));

        await waitFor(() => {
            expect(mocks.deleteSession).toHaveBeenCalledWith(session.id);
            expect(mocks.toast.warning).toHaveBeenCalledWith(
                i18n.t('launcher:rightRail.deleteBlockedByOwner'),
            );
        });
    });

    it('routes a direct Session ID deletion through the App owner', async () => {
        mocks.deleteSession.mockResolvedValue({ deleted: true });
        renderOverlay();
        fireEvent.change(enterSearchMode(), {
            target: { value: `SessionID: ${session.id}` },
        });

        const row = screen.getByText(session.title).closest<HTMLElement>('[data-history-direct-session-row]')!;
        fireEvent.contextMenu(row, { clientX: 160, clientY: 110 });

        expectSharedSessionMenu();
        const menu = document.querySelector<HTMLElement>('.session-context-menu')!;
        fireEvent.click(within(menu).getByRole('button', { name: i18n.t('launcher:rightRail.delete') }));
        const confirm = screen.getByText(i18n.t('app:historyOverlay.deleteTitle'))
            .closest<HTMLElement>('.glass-panel')!;
        fireEvent.click(within(confirm).getByRole('button', { name: i18n.t('app:historyOverlay.delete') }));

        await waitFor(() => {
            expect(mocks.deleteSession).toHaveBeenCalledWith(session.id);
            expect(mocks.toast.success).toHaveBeenCalledWith(
                i18n.t('app:historyOverlay.deleted'),
            );
        });
    });

    it('opens the same menu for a full-text search result', async () => {
        mocks.searchSessions.mockResolvedValue({
            queryId: 'query', nextCursor: null, removedSessionIds: [], totalCount: 1, queryTimeMs: 1,
            hits: [{
                session,
                sessionId: session.id,
                title: session.title,
                agentDir: session.agentDir,
                score: 1,
                matchType: 'title',
                snippet: null,
                snippetHighlights: [],
                titleHighlights: [],
                matchedRole: null,
                lastActiveAt: session.lastActiveAt,
                source: 'desktop',
                turnCount: 1,
            }],
        });
        renderOverlay();
        fireEvent.change(enterSearchMode(), {
            target: { value: 'Shared menu' },
        });

        const title = await screen.findByText(session.title);
        const row = title.closest<HTMLElement>('[data-history-search-session-row]')!;
        fireEvent.contextMenu(row, { clientX: 180, clientY: 130 });

        expectSharedSessionMenu();
    });

    it('uses a single Tag filter for both browse metadata and pre-limit full-text search', async () => {
        const taggedSession = { ...session, id: 'session-alpha', userTags: ['Alpha'] };
        const otherSession = { ...session, id: 'session-beta', title: 'Other session', userTags: ['Beta'] };
        mocks.searchSessions.mockResolvedValue({ queryId: 'query', nextCursor: null, removedSessionIds: [], hits: [], totalCount: 0, queryTimeMs: 1 });
        render(
            <HistorySearchOverlayContent
                projects={[project]}
                taskCenterData={taskCenterData({ sessions: [taggedSession, otherSession] })}
                onClose={vi.fn()}
                onOpenSession={vi.fn()}
                onRenameSession={vi.fn(async () => null)}
            />,
        );

        fireEvent.click(screen.getByRole('button', { name: i18n.t('common:sessionTags.allTags') }));
        fireEvent.click(screen.getByRole('option', { name: /Alpha/ }));
        expect(document.querySelectorAll('[data-history-session-row]')).toHaveLength(1);
        expect(screen.getByText(taggedSession.title)).toBeInTheDocument();
        expect(screen.queryByText(otherSession.title)).not.toBeInTheDocument();

        fireEvent.change(enterSearchMode(), { target: { value: 'needle' } });
        await waitFor(() => expect(mocks.searchSessions).toHaveBeenCalledWith(expect.objectContaining({ query: 'needle', tag: 'Alpha', workspaces: [], filters: expect.objectContaining({allVisible:true}) })));

        fireEvent.click(screen.getByRole('button', { name: 'Alpha' }));
        fireEvent.click(screen.getByRole('option', { name: i18n.t('common:sessionTags.allTags') }));
        expect(screen.getByPlaceholderText(i18n.t('app:historyOverlay.searchPlaceholder'))).toHaveValue('needle');
        await waitFor(() => expect(mocks.searchSessions).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'needle', tag: null, workspaces: [], filters: expect.objectContaining({allVisible:true}) })));
    });

    it('applies a clicked Tag intent as a clean aggregation and acknowledges it once', () => {
        const onConsumed = vi.fn();
        render(
            <HistorySearchOverlayContent
                projects={[project]}
                taskCenterData={taskCenterData({ sessions: [{ ...session, userTags: ['Alpha'] }] })}
                onClose={vi.fn()}
                onOpenSession={vi.fn()}
                onRenameSession={vi.fn(async () => null)}
                tagIntent={{ id: 7, tag: 'Alpha' }}
                onTagIntentConsumed={onConsumed}
            />,
        );

        expect(screen.getByRole('button', { name: 'Alpha' })).toBeInTheDocument();
        expect(onConsumed).toHaveBeenCalledOnce();
        expect(onConsumed).toHaveBeenCalledWith(7);
    });

    it('keeps stale history rows visible and offers retry when metadata refresh fails', () => {
        const refreshSessions = vi.fn();
        render(
            <HistorySearchOverlayContent
                projects={[project]}
                taskCenterData={taskCenterData({
                    sessionsError: 'failed',
                    actions: {
                        ...taskCenterData().actions,
                        refreshSessions,
                    } as TaskCenterData['actions'],
                })}
                onClose={vi.fn()}
                onOpenSession={vi.fn()}
                onRenameSession={vi.fn(async () => null)}
            />,
        );

        expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('app:historyOverlay.metadataFailed'));
        expect(screen.getByText(session.title)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: i18n.t('app:historyOverlay.retry') }));
        expect(refreshSessions).toHaveBeenCalledOnce();
    });
});
