import { describe, it, expect } from 'vitest';

import {
  serializeTabs,
  deserializeTabs,
  hydratePersistedState,
  pickDurableOverride,
  planRestoreTabs,
  type PersistedTabState,
} from './tabPersistence';
import { MAX_TABS, type ChatTab, type RecordTab, type Tab } from '@/types/tab';

function chatTab(over: Partial<ChatTab> = {}): ChatTab {
  return {
    id: `tab-${Math.random().toString(36).slice(2, 8)}`,
    agentDir: '/ws/a',
    sessionId: '11111111-2222-3333-4444-555555555555',
    view: 'chat',
    title: 'Chat A',
    sidecarConfigDisposition: 'push',
    ...over,
  };
}

function recordTab(over: Partial<RecordTab> = {}): RecordTab {
  return {
    id: `record-${Math.random().toString(36).slice(2, 8)}`,
    view: 'record',
    title: 'Weekly sync',
    recordId: 'record-1',
    ...over,
  };
}

describe('serializeTabs', () => {
  it('restores each list once, without persisting pending navigation or duplicating audio details', () => {
    const state = serializeTabs([
      { id: 'r', view: 'records', title: 'Records', target: { id: 'note', generation: 1 } },
      { id: 'r2', view: 'records', title: 'Records' },
      { id: 't', view: 'taskcenter', title: 'Tasks', target: { id: 'draft', generation: 2 } },
      recordTab({ id: 'audio' }), recordTab({ id: 'duplicate' }),
    ], 'r')!;
    expect(state.tabs.map(tab => tab.view)).toEqual(['records', 'taskcenter', 'record']);
    expect(JSON.stringify(state)).not.toContain('target');
  });

  it('keeps valid chat and single-instance list tabs', () => {
    const tabs: Tab[] = [
      chatTab({ id: 'a', sessionId: 'sid-a' }),
      { id: 'b', view: 'launcher', title: 'New Tab' },
      { id: 'c', view: 'settings', title: 'Settings' },
      { id: 'd', view: 'taskcenter', title: 'Tasks' },
      chatTab({ id: 'e', sessionId: 'pending-tab-e' }), // pending → dropped
      chatTab({ id: 'f', agentDir: '', sessionId: 'sid-f' }), // no workspace → dropped
    ];
    const state = serializeTabs(tabs, 'a');
    expect(state).not.toBeNull();
    expect(state!.tabs.map((t) => t.id)).toEqual(['a', 'd']);
  });

  it('whitelists fields — no runtime-only fields leak to disk', () => {
    const tab = chatTab({
      id: 'a',
      sessionId: 'sid-a',
      isGenerating: true,
      hasUnread: true,
      sidecarConfigDisposition: 'adopt',
      initialMessage: { text: 'secret draft' },
    });
    const state = serializeTabs([tab], 'a')!;
    expect(state.tabs[0]).toEqual({
      view: 'chat',
      id: 'a',
      agentDir: '/ws/a',
      sessionId: 'sid-a',
      title: 'Chat A',
    });
    expect(Object.keys(state.tabs[0])).not.toContain('isGenerating');
    expect(Object.keys(state.tabs[0])).not.toContain('initialMessage');
  });

  it('persists Record identity without runtime recording or seek projections', () => {
    const state = serializeTabs(
      [
        recordTab({
          id: 'record-tab',
          recordingStatus: 'recording',
          recordingMediaDurationMs: 12_000,
          recordSeekMediaMs: 4_000,
        }),
      ],
      'record-tab',
    )!;
    expect(state.tabs).toEqual([
      {
        view: 'record',
        id: 'record-tab',
        recordId: 'record-1',
        title: 'Weekly sync',
      },
    ]);
  });

  it('de-dupes by sessionId (first occurrence wins)', () => {
    const tabs = [
      chatTab({ id: 'a', sessionId: 'dup' }),
      chatTab({ id: 'b', sessionId: 'dup' }),
      chatTab({ id: 'c', sessionId: 'other' }),
    ];
    const state = serializeTabs(tabs, 'b')!;
    expect(state.tabs.map((t) => t.id)).toEqual(['a', 'c']);
    // active 'b' was deduped away → falls back to first surviving tab
    expect(state.activeTabId).toBe('a');
  });

  it('preserves activeTabId when it survives filtering', () => {
    const tabs = [chatTab({ id: 'a', sessionId: 's1' }), chatTab({ id: 'b', sessionId: 's2' })];
    expect(serializeTabs(tabs, 'b')!.activeTabId).toBe('b');
  });

  it('returns null when nothing is restorable', () => {
    const tabs: Tab[] = [{ id: 'b', view: 'launcher', title: 'New Tab' }];
    expect(serializeTabs(tabs, 'b')).toBeNull();
  });

  it('de-dupes by tab id (duplicate ids collide as React keys / owner ids)', () => {
    const tabs = [chatTab({ id: 'same', sessionId: 's1' }), chatTab({ id: 'same', sessionId: 's2' })];
    const state = serializeTabs(tabs, 'same')!;
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]).toEqual(expect.objectContaining({ view: 'chat', sessionId: 's1' }));
  });

  it('de-dupes Record tabs by recordId', () => {
    const state = serializeTabs(
      [recordTab({ id: 'record-a', recordId: 'same-record' }), recordTab({ id: 'record-b', recordId: 'same-record' })],
      'record-b',
    )!;
    expect(state.tabs.map((tab) => tab.id)).toEqual(['record-a']);
    expect(state.activeTabId).toBe('record-a');
  });

  it('caps at MAX_TABS', () => {
    const tabs = Array.from({ length: MAX_TABS + 5 }, (_, i) => chatTab({ id: `t${i}`, sessionId: `s${i}` }));
    expect(serializeTabs(tabs, 't0')!.tabs).toHaveLength(MAX_TABS);
  });
});

describe('deserializeTabs', () => {
  it('round-trips a serialized state', () => {
    const tabs = [chatTab({ id: 'a', sessionId: 's1' }), chatTab({ id: 'b', sessionId: 's2' })];
    const state = serializeTabs(tabs, 'b')!;
    const back = deserializeTabs(JSON.stringify(state));
    expect(back).toEqual(state);
  });

  it('returns null on bad JSON', () => {
    expect(deserializeTabs('{not json')).toBeNull();
    expect(deserializeTabs(null)).toBeNull();
    expect(deserializeTabs('')).toBeNull();
  });

  it('returns null on version mismatch', () => {
    const raw = JSON.stringify({
      version: 99,
      tabs: [{ id: 'a', agentDir: '/ws', sessionId: 's', title: 't' }],
      activeTabId: 'a',
    });
    expect(deserializeTabs(raw)).toBeNull();
  });

  it('skips malformed tab entries and pending sessions', () => {
    const raw = JSON.stringify({
      version: 1,
      tabs: [
        { id: 'a', agentDir: '/ws', sessionId: 's-a', title: 'A' },
        { id: 'b', sessionId: 's-b', title: 'missing agentDir' },
        { id: 'c', agentDir: '/ws', sessionId: 'pending-x', title: 'pending' },
        { id: 'd', agentDir: '/ws', sessionId: 's-d' }, // missing title
        'garbage',
      ],
      activeTabId: 'a',
    });
    const back = deserializeTabs(raw)!;
    expect(back.tabs.map((t) => t.id)).toEqual(['a']);
  });

  it('accepts tagged Record entries and rejects incomplete ones', () => {
    const raw = JSON.stringify({
      version: 1,
      tabs: [
        {
          view: 'record',
          id: 'record-tab',
          recordId: 'record-1',
          title: 'Meeting',
        },
        { view: 'record', id: 'missing-record-id', title: 'Invalid' },
      ],
      activeTabId: 'record-tab',
    });
    expect(deserializeTabs(raw)).toEqual({
      version: 1,
      tabs: [
        {
          view: 'record',
          id: 'record-tab',
          recordId: 'record-1',
          title: 'Meeting',
        },
      ],
      activeTabId: 'record-tab',
    });
  });

  it('re-dedups and re-caps defensively', () => {
    const raw = JSON.stringify({
      version: 1,
      tabs: [
        { id: 'a', agentDir: '/ws', sessionId: 'dup', title: 'A' },
        { id: 'b', agentDir: '/ws', sessionId: 'dup', title: 'B' },
      ],
      activeTabId: 'b',
    });
    const back = deserializeTabs(raw)!;
    expect(back.tabs.map((t) => t.id)).toEqual(['a']);
    expect(back.activeTabId).toBe('a'); // b deduped → fallback
  });

  it('de-dupes by tab id on read too', () => {
    const raw = JSON.stringify({
      version: 1,
      tabs: [
        { id: 'same', agentDir: '/ws', sessionId: 's1', title: 'A' },
        { id: 'same', agentDir: '/ws', sessionId: 's2', title: 'B' },
      ],
      activeTabId: 'same',
    });
    expect(deserializeTabs(raw)!.tabs).toHaveLength(1);
  });

  it('falls back activeTabId to first tab when stored active is gone', () => {
    const raw = JSON.stringify({
      version: 1,
      tabs: [{ id: 'a', agentDir: '/ws', sessionId: 's', title: 'A' }],
      activeTabId: 'missing',
    });
    expect(deserializeTabs(raw)!.activeTabId).toBe('a');
  });

  it('returns null when no valid tabs remain', () => {
    const raw = JSON.stringify({
      version: 1,
      tabs: [{ id: 'a' }],
      activeTabId: 'a',
    });
    expect(deserializeTabs(raw)).toBeNull();
  });
});

describe('hydratePersistedState', () => {
  const state: PersistedTabState = {
    version: 1,
    tabs: [
      {
        view: 'chat',
        id: 'a',
        agentDir: '/ws/a',
        sessionId: 's-a',
        title: 'A',
      },
      { view: 'record', id: 'b', recordId: 'record-b', title: 'B' },
    ],
    activeTabId: 'b',
  };

  it('hydrates Chat with pending Sidecar disposition and Record without a Session', () => {
    const { tabs, activeTabId } = hydratePersistedState(state);
    expect(activeTabId).toBe('b');
    expect(tabs).toEqual([
      {
        id: 'a',
        agentDir: '/ws/a',
        sessionId: 's-a',
        view: 'chat',
        title: 'A',
        sidecarConfigDisposition: 'pending',
      },
      { id: 'b', view: 'record', title: 'B', recordId: 'record-b' },
    ]);
  });
});

describe('pickDurableOverride', () => {
  const durable: PersistedTabState = {
    version: 1,
    tabs: [
      {
        view: 'chat',
        id: 'a',
        agentDir: '/ws/a',
        sessionId: 's-a',
        title: 'A',
      },
    ],
    activeTabId: 'a',
  };

  it('keeps the localStorage result when it restored tabs (it is at least as fresh)', () => {
    expect(pickDurableOverride(true, durable)).toBeNull();
  });

  it('adopts the durable snapshot only when localStorage came up empty', () => {
    expect(pickDurableOverride(false, durable)).toBe(durable);
  });

  it('returns null when there is no durable snapshot to fall back to', () => {
    expect(pickDurableOverride(false, null)).toBeNull();
  });

  it('returns null when the durable snapshot has no tabs', () => {
    expect(pickDurableOverride(false, { version: 1, tabs: [], activeTabId: null })).toBeNull();
  });
});

describe('planRestoreTabs (Issue #309 — pill restore merge)', () => {
  const launcher: Tab = { id: 'launch-1', view: 'launcher', title: 'New Tab', replaceOnRestore: true };
  function restored(id: string, session: string): Tab {
    return {
      id,
      agentDir: '/ws/a',
      sessionId: session,
      view: 'chat',
      title: id,
      sidecarConfigDisposition: 'pending',
    };
  }
  const candidate = {
    tabs: [restored('r1', 's-1'), restored('r2', 's-2'), restored('r3', 's-3')],
    activeTabId: 'r2',
  };

  it('restores a full window and the last active session after default workspace resolution', () => {
    const tabs = Array.from({ length: MAX_TABS }, (_, i) => chatTab({ id: 't' + i, sessionId: 's' + i }));
    const full = { tabs, activeTabId: tabs[MAX_TABS - 1].id };
    const boot = { ...launcher, launcherWorkspacePath: '/auto-selected' };
    expect(planRestoreTabs([boot], full)).toEqual(full);
  });

  it('keeps an interacted launcher even before its workspace resolves, and preserves other launchers', () => {
    for (const replaceOnRestore of [false, undefined]) {
      const inUse = { ...launcher, replaceOnRestore };
      expect(planRestoreTabs([inUse], candidate, 2)?.tabs).toEqual([inUse, candidate.tabs[0]]);
    }
  });

  it('replaces a pristine lone launcher and keeps the candidate active tab', () => {
    const plan = planRestoreTabs([launcher], candidate);
    expect(plan).not.toBeNull();
    expect(plan!.tabs.map((t) => t.id)).toEqual(['r1', 'r2', 'r3']);
    expect(plan!.activeTabId).toBe('r2');
  });

  it('appends (not replaces) when real work is already open, deduped by sessionId', () => {
    const open: Tab = {
      id: 'open-1',
      agentDir: '/ws/b',
      sessionId: 's-2',
      view: 'chat',
      title: 'Open',
      sidecarConfigDisposition: 'push',
    };
    const plan = planRestoreTabs([open], candidate);
    // s-2 already open → r2 dropped; r1 + r3 appended after the live tab.
    expect(plan!.tabs.map((t) => t.id)).toEqual(['open-1', 'r1', 'r3']);
    // candidate active (r2) was deduped out → falls back to first restored in list.
    expect(plan!.activeTabId).toBe('r1');
  });

  it('restores Record tabs and de-dupes an already-open Record by recordId', () => {
    const openRecord = recordTab({ id: 'open-record', recordId: 'record-1' });
    const candidateWithRecords = {
      tabs: [
        recordTab({ id: 'duplicate-record', recordId: 'record-1' }),
        recordTab({ id: 'new-record', recordId: 'record-2' }),
      ],
      activeTabId: 'duplicate-record',
    };
    const plan = planRestoreTabs([openRecord], candidateWithRecords);
    expect(plan!.tabs.map((tab) => tab.id)).toEqual(['open-record', 'new-record']);
    expect(plan!.activeTabId).toBe('new-record');
  });

  it('collapses multiple missing-Record fallbacks to one Task Center singleton', () => {
    const firstFallback: Tab = { id: 'missing-record-1', view: 'taskcenter', title: 'Records' };
    const secondFallback: Tab = { id: 'missing-record-2', view: 'taskcenter', title: 'Records' };
    const plan = planRestoreTabs(
      [launcher],
      { tabs: [firstFallback, secondFallback], activeTabId: secondFallback.id },
    );

    expect(plan).toEqual({ tabs: [firstFallback], activeTabId: firstFallback.id });
  });

  it('does not restore a missing-Record fallback beside an existing Task Center', () => {
    const existing: Tab = { id: 'tasks', view: 'taskcenter', title: 'Tasks' };
    const fallback: Tab = { id: 'missing-record', view: 'taskcenter', title: 'Records' };

    expect(planRestoreTabs([existing], { tabs: [fallback], activeTabId: fallback.id })).toBeNull();
  });

  it('never lets activeTabId point outside the list when the cap slices it off', () => {
    const open: Tab = {
      id: 'open-1',
      agentDir: '/ws/b',
      sessionId: 's-x',
      view: 'chat',
      title: 'Open',
      sidecarConfigDisposition: 'push',
    };
    // maxTabs=2: base [open-1] + r1 → r2/r3 (incl. active r2) sliced off.
    const plan = planRestoreTabs([open], candidate, 2);
    expect(plan!.tabs.map((t) => t.id)).toEqual(['open-1', 'r1']);
    expect(plan!.tabs.some((t) => t.id === plan!.activeTabId)).toBe(true);
    expect(plan!.activeTabId).toBe('r1');
  });

  it('returns null when there is nothing to restore', () => {
    expect(planRestoreTabs([launcher], { tabs: [], activeTabId: null })).toBeNull();
  });

  it('returns null when every candidate tab is already open (all deduped)', () => {
    const open: Tab = {
      id: 'open-1',
      agentDir: '/ws/b',
      sessionId: 's-1',
      view: 'chat',
      title: 'Open',
      sidecarConfigDisposition: 'push',
    };
    // single candidate, already open, base is not a pristine launcher → nothing to add.
    expect(
      planRestoreTabs([open], {
        tabs: [restored('r1', 's-1')],
        activeTabId: 'r1',
      }),
    ).toBeNull();
  });
});

it('restores the locator of an unadmitted discussion without replaying its input', () => {
  const state = serializeTabs([chatTab({ id: 'draft-tab', sessionId: 'pending-draft-tab', discussionId: 'discussion-draft', initialMessage: { text: 'full original input' } })], 'draft-tab')!;
  expect(state.tabs).toHaveLength(1);
  const restored = hydratePersistedState(state).tabs[0];
  expect(restored).toMatchObject({ discussionId: 'discussion-draft', sessionId: 'pending-draft-tab' });
  expect(restored).not.toHaveProperty('initialMessage');
  expect(deserializeTabs(JSON.stringify({ ...state, tabs: [{ ...state.tabs[0], discussionId: '../escape' }] }))).toBeNull();
});
