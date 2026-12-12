import { describe, expect, it } from 'vitest';
import type { Task } from '@/../shared/types/task';
import { compareTasks, filterTasks, matchesProject, needsRecovery } from './taskProjection';

const row = (id: string, status: Task['status'], options: Partial<Task> = {}): Task => ({
  id, name: id, status, executor: 'agent', workspaceId: 'a', workspacePath: '/work',
  executionMode: 'recurring', runMode: 'new-session', sessionIds: [], tags: [],
  statusHistory: [], dispatchOrigin: 'direct', updatedAt: 1, createdAt: 1, ...options,
});

describe('shared task list projection', () => {
  it('counts recovery as a subset and preserves stopped and terminal states', () => {
    const rows = [
      row('enabled', 'running'), row('active', 'running', { executionState: 'running' }),
      row('blocked', 'blocked'), row('manual', 'stopped'), row('plan', 'todo'), row('verify', 'verifying'),
      row('done', 'done', { executionState: 'stop_failed' }), row('old', 'archived'), row('gone', 'deleted'),
    ];
    const groups = filterTasks(rows);
    expect(groups.current).toHaveLength(6);
    expect(groups.attention.map(t => t.id)).toEqual(['blocked']);
    expect(groups.done.map(t => t.id)).toEqual(['done']);
    expect(groups.archived.map(t => t.id)).toEqual(['old']);
    expect(needsRecovery(row('retry', 'stopped', { executionState: 'stop_failed' }))).toBe(true);
    expect(groups.current.sort((a,b) => compareTasks(a,b,'priority',t => t.name)).map(t => t.id))
      .toEqual(['blocked', 'active', 'verify', 'enabled', 'plan', 'manual']);
  });

  it('sorts by scheduler time, missing last, and uses stable IDs for ties', () => {
    const rows = [row('b', 'running'), row('c', 'running', { nextExecutionAt: 3 }), row('a', 'running')];
    expect(rows.sort((a,b) => compareTasks(a,b,'next',t => t.id)).map(t => t.id)).toEqual(['c','a','b']);
  });

  it('never attaches a stale task to a replacement project at the same path', () => {
    const project = { id: 'b', path: '/work' };
    expect(matchesProject(row('moved', 'running', { workspaceId: 'b', workspacePath: '/earlier' }), project)).toBe(true);
    expect(matchesProject(row('old', 'running'), project)).toBe(false);
    expect(matchesProject(row('legacy', 'running', { workspaceId: '/work' }), project)).toBe(true);
  });
});
