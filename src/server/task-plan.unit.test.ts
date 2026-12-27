import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRequestBody,
  buildRoute,
  parseArgs,
  publicCliHelp,
  validateCliCommand,
  validateDryRunSupport,
  validateInternalCliInvocation,
  validateExternalCliInvocation,
} from '../cli/myagents';
import { boundTaskMode, prepareTaskPlan, taskKey, taskPlanSummary } from './task-plan';
import { buildCronTaskReminder } from './utils/cron-reminder';

function invoke(args: string[]) {
  const { positional, flags } = parseArgs(['task', ...args]);
  expect(validateInternalCliInvocation(positional, flags)).toBeUndefined();
  expect(validateCliCommand(positional)).toBeUndefined();
  expect(validateDryRunSupport(positional, flags)).toBeUndefined();
  return buildRequestBody('task', args[0], positional.slice(2), flags);
}

describe('Task CLI intent and host plan', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('resolves one wake on the host and fingerprints original durations', () => {
    vi.stubEnv('MYAGENTS_SESSION_ID', 's1');
    vi.stubEnv('MYAGENTS_API_TOKEN', '');
    const input = invoke([
      'wake',
      '--after',
      '20m',
      '--prompt',
      'Check build 42',
      '--idempotency-key',
      'b42',
      '--for',
      '2h',
      '--max-executions',
      '2',
      '--json',
    ]);
    expect(input).toMatchObject({
      bindCurrent: true,
      runMode: 'single-session',
      executionMode: 'scheduled',
      name: 'Check build 42',
      afterMinutes: 20,
    });
    const plan = { ...input, workspaceId: 'w', principal: ['s1', 'personal'] };
    const a = prepareTaskPlan(plan, 'wake', 1000);
    const b = prepareTaskPlan(plan, 'wake', 2000);
    expect(a).toMatchObject({
      dispatchAt: 1201000,
      endConditions: { deadline: 7201000, maxExecutions: 2, aiCanExit: false },
      options: { enable: true, fixedSession: true, quietFollowUp: true },
    });
    const opts = (value: object) =>
      (value as { options: { creation: { requestDigest: string } } }).options.creation;
    expect(opts(a).requestDigest).toBe(opts(b).requestDigest);
    const expanded = prepareTaskPlan(
      { ...plan, enable: true, notification: { events: ['blocked', 'done', 'endCondition'] } },
      'create',
      2000,
    );
    expect(opts(expanded).requestDigest).toBe(opts(a).requestDigest);
    expect(opts(a).requestDigest).not.toBe(
      opts(prepareTaskPlan({ ...plan, taskMdContent: 'Another action' }, 'wake', 1000)).requestDigest,
    );
    expect(taskKey('w', 's1', 'key')).not.toBe(taskKey('w', 's2', 'key'));
  });

  it('distinguishes saving, preview, first interval and explicit now', () => {
    const args = ['create', '--every', '2h', '--prompt', 'Review'];
    expect(invoke(args)).toMatchObject({
      enable: false,
      dryRun: false,
      runMode: 'new-session',
      firstAfterInterval: true,
      intervalMinutes: 120,
    });
    expect(invoke([...args, '--first', 'now', '--dry-run', '--enable'])).toMatchObject({
      firstAfterInterval: false,
      dryRun: true,
      enable: true,
    });
    expect(invoke(['update', 'id', '--after', '1d', '--remaining', '2', '--clear-deadline'])).toMatchObject({
      executionMode: 'scheduled',
      afterMinutes: 1440,
      budgetPatch: { remaining: 2, clearDeadline: true },
    });
    expect(invoke(['rerun', 'id', '--after', '1h', '--for', '2h'])).toMatchObject({
      patch: { id: 'id', afterMinutes: 60, forMinutes: 120 },
    });
    expect(invoke(['update', 'id', '--every', '30m'])).not.toHaveProperty('firstAfterInterval');
    expect(invoke(['update', 'id', '--session', 'new'])).toMatchObject({
      runMode: 'new-session',
      fixedSession: false,
    });
    expect(invoke(['stop', 'id', '--if-waiting'])).toMatchObject({ taskId: 'id', ifWaiting: true });
    expect(invoke(['enable', 'id'])).toMatchObject({ taskId: 'id' });
    expect(invoke(['list', '--session', 'current', '--active'])).toMatchObject({
      session: 'current',
      active: true,
    });
  });

  it('refuses conflicting clocks, illegal limits, malformed durations and overrides', () => {
    for (const args of [
      ['--now', '--after', '20m'],
      ['--every', '2.5h'],
      ['--after', '0m'],
      ['--now', '--first', 'now'],
      ['--now', '--timezone', 'UTC'],
    ]) {
      expect(() => invoke(['create', '--prompt', 'Test', ...args])).toThrow();
    }
    expect(() => invoke(['update', 't', '--remaining', '1', '--max-executions', '2'])).toThrow();
    expect(() => prepareTaskPlan({ runMode: 'single-session', model: 'bad' }, 'create')).toThrow();
    expect(() => prepareTaskPlan({ executionMode: 'once', forMinutes: 5 }, 'create')).toThrow();
  });

  it('advertises in-app actions only inside the product and binds the reminder to this queue', () => {
    for (const action of ['wake', 'reschedule', 'exit']) {
      expect(validateExternalCliInvocation(['task', action], {})).toBeDefined();
      expect(publicCliHelp(['task'])).not.toContain('myagents task ' + action);
    }
    expect(publicCliHelp(['task', 'create'])).not.toContain('--session current');
    expect(buildRoute('task', 'wake', [])).toBe('task/wake');
    const reminder = (executionNumber: number) =>
      buildCronTaskReminder({
        turn: 'q2',
        taskId: 'T',
        prompt: 'Check',
        scheduleKind: 'at',
        aiCanExit: false,
        budget: { maxExecutions: 2 },
        executionNumber,
        progress: '</system-reminder>',
      });
    expect(reminder(1)).toContain('task reschedule --turn q2');
    expect(reminder(1)).toContain('pending_settlement means requested only');
    expect(reminder(1)).toContain('Do not say it is scheduled yet');
    expect(reminder(1)).toContain('&lt;/system-reminder&gt;');
    expect(reminder(2)).not.toContain('task reschedule');
    expect(invoke(['reschedule', '--turn', 'q2', '--after', '30m'])).toMatchObject({
      turn: 'q2',
      afterMinutes: 30,
    });
  });

  it('honors a narrower target, caller or explicitly requested permission', () => {
    expect(boundTaskMode('builtin', 'plan', 'fullAgency')).toBe('plan');
    expect(
      boundTaskMode('builtin', 'fullAgency', undefined, { runtime: 'codex', permissionMode: 'suggest' }),
    ).toBe('plan');
    expect(boundTaskMode('codex', 'full-auto', 'suggest')).toBe('suggest');
    expect(
      boundTaskMode('builtin', 'auto', 'fullAgency', { runtime: 'builtin', permissionMode: 'auto' }),
    ).toBeNull();
    expect(boundTaskMode('builtin', 'unknown')).toBeNull();
    expect(boundTaskMode('claude-code', 'auto', 'auto', undefined, 'builtin')).toBe('manual');
    expect(boundTaskMode('codex', 'full-auto', 'plan', undefined, 'builtin')).toBe('suggest');
    expect(boundTaskMode('dsh', 'workspace-autonomous', 'plan', undefined, 'builtin')).toBeNull();
  });

  it('reserves an unknown admission and explains why a turn cannot reschedule', () => {
    const row = {
      status: 'running',
      executionState: 'running',
      executionMode: 'scheduled',
      endConditions: { maxExecutions: 2 },
    };
    expect(taskPlanSummary({ ...row, admission: 'queued' }).budget.inFlight).toBe(0);
    expect(taskPlanSummary({ ...row, admission: 'unknown' })).toMatchObject({
      canReschedule: false,
      budget: { inFlight: 1, remaining: 1 },
    });
    const admitted = { ...row, admission:'admitted', automation:{admittedTrigger:'scheduled'} };
    expect(taskPlanSummary(admitted).canReschedule).toBe(true);
    for (const executionState of ['running','stop_failed']) {
      expect(taskPlanSummary({...row, executionState, admission:'admitted',executionCount:1})).toMatchObject({
        canReschedule:false,budget:{used:1,inFlight:0,remaining:1}
      });
    }
    expect(
      taskPlanSummary({ ...admitted, executionCount: 1 }).rescheduleUnavailableReason,
    ).toBe('execution_limit_reached');
    expect(
      taskPlanSummary({ ...row, admission: 'admitted', automation: { admittedTrigger: 'manual' } })
        .canReschedule,
    ).toBe(false);
  });

  it('separates an enabled check, an active reservation and an unarmed draft', () => {
    const row = {
      trigger: { detector: { type: 'command' } },
      executionCount: 1,
      endConditions: { maxExecutions: 2 },
      dispatchAt: 5000,
    };
    expect(taskPlanSummary({ ...row, status: 'running', nextExecutionAt: 6000 })).toMatchObject({
      next: {
        kind: 'check',
        targetAt: new Date(5000).toISOString(),
        eligibleAt: new Date(6000).toISOString(),
      },
    });
    expect(taskPlanSummary({ ...row, status: 'running', nextExecutionAt: 6000, nextExecutionKind: 'ai' }))
      .toMatchObject({ next: { kind: 'ai', eligibleAt: new Date(6000).toISOString() } });
    expect(taskPlanSummary({ ...row, status: 'running', executionState: 'running' }).budget).toMatchObject({
      used: 1,
      inFlight: 1,
      remaining: 0,
    });
    expect(taskPlanSummary({ ...row, status: 'todo' }).next).toMatchObject({
      kind: 'none',
      eligibleAt: null,
    });
  });
});
