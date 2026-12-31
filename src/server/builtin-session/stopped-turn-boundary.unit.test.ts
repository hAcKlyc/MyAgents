import { describe, expect, it } from 'vitest';
import { createTranscriptProjection, type TranscriptMessage } from '../../shared/sessionTranscript';
import { stoppedBuiltinResumeAt, stoppedBuiltinTail } from './stopped-turn-boundary';

function fixture() {
  const projection = createTranscriptProjection();
  const root: TranscriptMessage = { id: 'u', role: 'user', turnId: 't', timestamp: 't', content: 'run', sdkInputUuid: 'input' };
  const tail: TranscriptMessage = { id: 'a', role: 'assistant', turnId: 't', timestamp: 't', content: [], sdkUuid: 'B' };
  projection.turns.set('t', { id: 't', status: 'stopped', rootUserMessageId: root.id, startedAt: 't' });
  projection.messages.set(root.id, root);
  projection.messages.set(tail.id, tail);
  return { projection, root, tail };
}

const user = (uuid: string, content: unknown = 'question') =>
  ({ type: 'user' as const, uuid, parent_tool_use_id: null, message: { content } });
const assistant = (uuid: string) => ({ type: 'assistant' as const, uuid, parent_tool_use_id: null,
  message: { content: [{ type: 'tool_use', id: 'read' }, { type: 'tool_use', id: 'write' }] } });
const result = (id: string) => user(id, [{ type: 'tool_result', tool_use_id: id }]);
const chain = [assistant('A'), user('input'), assistant('B'), result('read'), result('write'), user('next')];

describe('stopped native context', () => {
  it('keeps completed tools without consuming another prompt or changing the assistant UUID', () => {
    const { projection, tail } = fixture();
    expect(stoppedBuiltinTail(projection)).toBe(tail);
    expect(stoppedBuiltinResumeAt(projection, tail, chain, 'A')).toBe('write');
    expect(stoppedBuiltinResumeAt(projection, tail, chain.slice(0, 3).concat(result('foreign')))).toBe('B');
    expect(tail.sdkUuid).toBe('B');
  });

  it('accepts only the submitted retries in order and leaves the original checkpoint intact', () => {
    const { projection, root, tail } = fixture();
    root.sdkRetryInputUuids = ['u2', 'u3'];
    const retried = (...inputs: ReturnType<typeof user>[]) => [...chain.slice(0, 2), ...inputs, ...chain.slice(2)];
    expect(stoppedBuiltinResumeAt(projection, tail, retried(user('u2'), user('u3')), 'A')).toBe('write');
    expect(stoppedBuiltinResumeAt(projection, tail, retried(user('u3'), user('u2')), 'A')).toBeUndefined();
    expect(stoppedBuiltinResumeAt(projection, tail, retried(user('u2'), user('other')), 'A')).toBeUndefined();
    expect(stoppedBuiltinResumeAt(projection, tail, retried(result('u2')), 'A')).toBeUndefined();
    expect(root.sdkInputUuid).toBe('input');
  });

  it('keeps a verified unanswered input across pre-admission of another user', () => {
    const { projection, root, tail } = fixture();
    projection.messages.delete(tail.id);
    projection.turns.set('new', { id: 'new', startedAt: 't', status: 'running', rootUserMessageId: 'new' });
    projection.messages.set('new', { ...root, id: 'new', turnId: 'new', sdkInputUuid: 'next' });
    expect(stoppedBuiltinTail(projection)).toBe(root);
    expect(stoppedBuiltinResumeAt(projection, root, chain.slice(0, 2), 'A')).toBe('input');
    expect(stoppedBuiltinResumeAt(projection, root, [assistant('A'), result('input')], 'A')).toBeUndefined();
  });

  it('uses the exact input for an unstamped fragment only when it ends the native chain', () => {
    const { projection, root, tail } = fixture();
    delete tail.sdkUuid;
    expect(stoppedBuiltinResumeAt(projection, tail, chain.slice(0, 2), 'A')).toBe('input');
    expect(stoppedBuiltinResumeAt(projection, tail, chain, 'A')).toBeUndefined();
    root.sdkRetryInputUuids = ['retry'];
    const retried = [...chain.slice(0, 2), assistant('limited'), user('retry')];
    expect(stoppedBuiltinResumeAt(projection, tail, retried, 'A')).toBe('retry');
    expect(stoppedBuiltinResumeAt(projection, root, retried, 'A')).toBe('retry');
    expect(stoppedBuiltinResumeAt(projection, tail, [...retried, assistant('unknown')], 'A')).toBeUndefined();
    expect(stoppedBuiltinResumeAt(projection, tail, [...chain.slice(0, 2), user('other'), user('retry')], 'A')).toBeUndefined();
    expect(stoppedBuiltinResumeAt(projection, tail, [...chain.slice(0, 2), result('retry')], 'A')).toBeUndefined();
  });

  it('cannot supersede an unrelated explicit anchor or cross a different input', () => {
    const { projection, tail } = fixture();
    expect(stoppedBuiltinResumeAt(projection, tail, chain, 'absent')).toBeUndefined();
    expect(stoppedBuiltinResumeAt(projection, tail, chain, 'next')).toBeUndefined();
    expect(stoppedBuiltinResumeAt(projection, tail, [chain[0], user('other'), chain[2]], 'A')).toBeUndefined();
    expect(stoppedBuiltinResumeAt(projection, tail, [...chain.slice(0, 2), user('other'), chain[2]], 'A')).toBeUndefined();
    projection.turns.get('t')!.status = 'error';
    expect(stoppedBuiltinTail(projection)).toBeUndefined();
    expect(stoppedBuiltinResumeAt(projection, tail, chain, 'A')).toBeUndefined();
  });
});
