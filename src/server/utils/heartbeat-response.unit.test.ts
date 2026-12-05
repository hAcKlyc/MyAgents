import { describe, expect, it } from 'vitest';

import { heartbeatScenario, heartbeatDeliveryResult, heartbeatReminderOpen, isSilentPrimaryHeartbeat, stripHeartbeatToken } from './heartbeat-response';
import type { SessionOrigin } from '../../shared/session-origin';

describe('stripHeartbeatToken', () => {
  it('keeps real heartbeat output and suppresses acknowledgements', () => {
    expect(stripHeartbeatToken('', 300)).toEqual({ status: 'silent', reason: 'empty' });
    expect(stripHeartbeatToken('**HEARTBEAT_OK**', 300)).toEqual({
      status: 'silent',
      reason: 'heartbeat_ok',
    });
    expect(stripHeartbeatToken('<em>HEARTBEAT_OK</em>', 300)).toEqual({
      status: 'silent',
      reason: 'heartbeat_ok',
    });
    expect(stripHeartbeatToken('需要处理一个异常', 300)).toEqual({
      status: 'content',
      text: '需要处理一个异常',
    });
    expect(stripHeartbeatToken(`HEARTBEAT_OK\n${'x'.repeat(301)}`, 300)).toEqual({
      status: 'content',
      text: 'x'.repeat(301),
    });
  });
});

describe('primary heartbeat turn and delivery', () => {
  it('hides acknowledgements from successful primary invocations at the configured limit', () => {
    const origin: SessionOrigin = { kind: 'agent-channel', surface: 'channel_heartbeat' };
    const prompt = (primary: boolean) => `<system-reminder>\n${heartbeatReminderOpen(3, primary)}\nCheck progress\n</HEARTBEAT>\n</system-reminder>`;
    const inputText = prompt(true);
    expect(isSilentPrimaryHeartbeat({ origin, inputText }, 'HEARTBEAT_OK\nabc')).toBe(true);
    expect(isSilentPrimaryHeartbeat({ origin, inputText }, 'HEARTBEAT_OK\nabcd')).toBe(false);
    expect(isSilentPrimaryHeartbeat({ origin, inputText }, 'abc')).toBe(false);
    expect(isSilentPrimaryHeartbeat({ origin, inputText: prompt(false) }, 'HEARTBEAT_OK')).toBe(false);
    expect(isSilentPrimaryHeartbeat({ inputText }, 'HEARTBEAT_OK')).toBe(false);
  });

  it('uses a desktop widget-capable scenario with no IM and retains the legacy channel shape otherwise', () => {
    expect(heartbeatScenario({surface:'primary-desktop',source:'desktop'})).toEqual({type:'desktop'});
    for (const surface of [undefined,'primary-im'] as const) {
      expect(heartbeatScenario({surface,source:'telegram_private'})).toEqual({
        type:'agent-channel',platform:'telegram',sourceType:'private',hostInteraction:{askUserQuestion:'none'},
      });
    }
  });
  it.each(['primary-desktop','primary-im'] as const)('preserves final content and silent semantics for %s', surface => {
    expect(heartbeatDeliveryResult('report',300,surface,'tool_only',false)).toEqual({status:'content',text:'report'});
    expect(heartbeatDeliveryResult('HEARTBEAT_OK',300,surface,'tool_only',false)).toEqual({status:'silent',reason:'heartbeat_ok'});
    expect(heartbeatDeliveryResult('',300,surface,'auto',true)).toEqual({status:'silent',reason:'no_response'});
    expect(heartbeatDeliveryResult('',300,surface,'auto',false)).toEqual({status:'error',text:'AI did not respond'});
    expect(heartbeatDeliveryResult('report',300,undefined,'tool_only',false)).toEqual({status:'suppressed',reason:'tool_only'});
  });
});
