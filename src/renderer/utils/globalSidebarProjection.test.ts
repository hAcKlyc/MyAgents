import { describe, expect, it } from 'vitest';

import type { ChatTab, LauncherTab, Tab } from '@/types/tab';
import { resolveGlobalSidebarProjectId } from './globalSidebarProjection';

const launcher = (workspacePath?: string): LauncherTab => ({
  id: 'tab-1',
  view: 'launcher',
  title: 'Tab',
  launcherWorkspacePath: workspacePath,
});

const chat = (agentDir: string): ChatTab => ({
  id: 'tab-1',
  view: 'chat',
  title: 'Chat',
  agentDir,
  sessionId: 'session-1',
  sidecarConfigDisposition: 'push',
});

describe('resolveGlobalSidebarProjectId', () => {
  const projects = [{ id: 'project', path: '/work/current' }];
  const noSessions = new Map<string, string>();

  it('projects the workspace selected by the active Launcher', () => {
    expect(resolveGlobalSidebarProjectId(launcher('/work/current'), projects, noSessions, noSessions)).toBe('project');
  });

  it('uses path fallback only for an unborn Session without a known launch project', () => {
    const tab = chat('/work/current');
    expect(resolveGlobalSidebarProjectId({ ...tab, sessionId: 'pending-tab-1' }, projects, noSessions, noSessions)).toBe('project');
    expect(resolveGlobalSidebarProjectId({ ...tab, launchWorkspaceProjectId: 'project' }, projects, noSessions, noSessions)).toBe('project');
    expect(resolveGlobalSidebarProjectId(tab, projects, noSessions, noSessions)).toBeNull();
  });

  it('keeps a pending Chat on its launch project after its directory moves', () => {
    const tab = { ...chat('/work/former'), sessionId: 'pending-tab-1', launchWorkspaceProjectId: 'project' };
    const replacement = { id: 'replacement', path: '/work/former' };
    expect(resolveGlobalSidebarProjectId(tab, [...projects, replacement], noSessions, noSessions)).toBe('project');
    expect(resolveGlobalSidebarProjectId(tab, [replacement], noSessions, noSessions)).toBeNull();
  });

  it('selects the configured main conversation’s project during the metadata read', () => {
    expect(resolveGlobalSidebarProjectId(chat('/work/old-root'), projects, noSessions, new Map([['session-1', 'project']]))).toBe('project');
  });

  it('selects the explicit owner when another project has the same current directory', () => {
    const catalog = [{ id: 'other', path: '/work/current' }, ...projects];
    expect(resolveGlobalSidebarProjectId(chat('/work/old-root'), catalog, new Map([['session-1', 'project']]), noSessions)).toBe('project');
    expect(resolveGlobalSidebarProjectId(launcher('/work/current'), catalog, noSessions, noSessions)).toBeNull();
  });

  it.each([null, 'archived-project'])('does not mark a workspace for an unavailable owner (%s)', projectId => {
    expect(resolveGlobalSidebarProjectId(chat('/work/current'), projects, new Map([['session-1', projectId]]), noSessions)).toBeNull();
  });

  it.each(['settings', 'capabilities', 'taskcenter', 'space'] as const)(
    'does not leak stale workspace context into a %s tab',
    (view) => {
      const tab: Tab = { id: 'tab-1', view, title: 'Tab' };
      expect(resolveGlobalSidebarProjectId(tab, projects, noSessions, noSessions)).toBeNull();
    },
  );
});
