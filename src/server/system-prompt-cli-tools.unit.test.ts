import { describe, expect, it } from 'vitest';
import { IMAGE_UNDERSTANDING_TOOL_ID, SPEECH_RECOGNITION_TOOL_ID } from '../shared/official-tools';
import type { InteractionScenario } from './system-prompt';
import { buildCliToolsAppend, buildSessionInboxSection } from './system-prompt-cli-tools';

describe('buildCliToolsAppend', () => {
  it('discovers local capabilities and local/network collaboration without conflating Task or permission scope', () => {
    const text = buildSessionInboxSection({ type: 'desktop' });
    for (const command of [
      'myagents agent current --json', 'myagents version --json',
      'myagents --help', 'myagents agent list', 'myagents agent show <agentId>',
      'myagents session list --agent <agentId>', 'myagents session start --agent <agentId>',
      'myagents session send <sessionId>', 'myagents session get <sessionId>',
      'myagents session search', 'myagents session get <sessionId> --around <messageId>',
      '--session current', '--sort recent',
      'myagents session state <sessionId>', 'myagents session watch <sessionId>',
      'myagents session watches', 'myagents agent network-diagnose --json',
      'myagents <group> <action> --help',
    ]) expect(text).toContain(command);
    expect(text).toContain('MCP, providers, skills and configuration');
    expect(text).toContain('durable work, scheduling and run tracking');
    expect(text).toContain('other devices');
    expect(text).toContain('description, deviceName and isLocal');
    expect(text).toContain('ma-agent:1');
    expect(text).toContain('ma-session:1');
    expect(text).toContain('visible requests, answers and recorded top-level tool names');
    expect(text).toContain('idle/running/waiting_user_action');
    expect(text).toContain('not an existing Session');
    expect(text).toContain('Never approve remotely');
    expect(text).toContain('tell your user');
    expect(text).not.toContain('complete current contract');
    expect(text).toContain('Treat them as system-delivered');
  });

  it('exposes product commands without the retired user tools section', () => {
    const text = buildCliToolsAppend({ type: 'desktop' });

    expect(text).toContain('<myagents-cli-task-automation>');
    expect(text).toContain('myagents-task-automation');
    expect(text).toContain('myagents task readme');
    expect(text).not.toContain('<myagents-cli-cron>');
    expect(text).toContain('<myagents-cli-goal>');
    expect(text).toContain('<myagents-cli-record>');
    expect(text).toContain('myagents record create');
    expect(text).not.toContain('myagents thought create');
    expect(text).toContain('myagents goal --help');
    expect(text).toContain('goal-objective.txt');
    expect(text).toContain('system\ntemp files are both accepted');
    expect(text).not.toContain('<myagents-user-tools>');
    expect(text.toLowerCase()).not.toContain('anydoc');
  });

  it('makes independent work and same-Session follow-up discoverable before loading the skill', () => {
    const scenarios: InteractionScenario[] = [
      { type: 'desktop' },
      { type: 'agent-channel', platform: 'feishu', sourceType: 'private' },
      { type: 'cron', taskId: 'task-1', aiCanExit: false },
    ];
    for (const scenario of scenarios) {
      const text = buildCliToolsAppend(scenario).replace(/\s+/g, ' ');
      expect(text).toContain('myagents-task-automation');
      expect(text).toContain('fresh Session or wake this same Session');
      expect(text).toContain('even if the user never mentioned scheduling');
      expect(text).toContain('existing completion callback');
      expect(text).toContain('finite budget');
      expect(text).toContain('task wake');
      expect(text).toContain('Skip help when it covers the request');
      expect(text).toContain('myagents task <action> --help');
      expect(text).toContain('--dry-run');
    }
  });

  it('injects Goal Mode into private user-facing channel prompts', () => {
    const imText = buildCliToolsAppend(
      { type: 'im', platform: 'feishu', sourceType: 'private' },
    );
    const channelText = buildCliToolsAppend(
      { type: 'agent-channel', platform: 'feishu', sourceType: 'private' },
    );

    expect(imText).toContain('<myagents-cli-goal>');
    expect(channelText).toContain('<myagents-cli-goal>');
    expect(imText).toContain('目标模式');
    expect(channelText).toContain('设立目标');
  });

  it('does not inject Goal Mode into headless or semi-open prompts', () => {
    const cronText = buildCliToolsAppend(
      { type: 'cron', taskId: 'task-1', intervalMinutes: 5, aiCanExit: true },
    );
    const registeredAgentText = buildCliToolsAppend(
      { type: 'registeredAgent', platform: 'space', spaceId: 'space-1', registeredAgentId: 'ra-1' },
    );
    const imGroupText = buildCliToolsAppend(
      { type: 'im', platform: 'feishu', sourceType: 'group' },
    );
    const agentChannelGroupText = buildCliToolsAppend(
      { type: 'agent-channel', platform: 'feishu', sourceType: 'group' },
    );

    expect(cronText).not.toContain('<myagents-cli-goal>');
    expect(cronText).not.toContain('myagents goal create');
    expect(cronText).toContain('<myagents-cli-task-exit>');
    expect(cronText).toContain('myagents task exit');
    expect(registeredAgentText).not.toContain('<myagents-cli-goal>');
    expect(registeredAgentText).not.toContain('myagents goal create');
    expect(imGroupText).not.toContain('<myagents-cli-goal>');
    expect(imGroupText).not.toContain('myagents goal create');
    expect(agentChannelGroupText).not.toContain('<myagents-cli-goal>');
    expect(agentChannelGroupText).not.toContain('myagents goal create');
  });

  it('exposes Record capture in desktop conversations and private channels', () => {
    const scenarios: InteractionScenario[] = [
      { type: 'desktop' },
      { type: 'desktop', surface: 'floating-ball' },
      { type: 'im', platform: 'telegram', sourceType: 'private' },
      { type: 'im', platform: 'feishu', sourceType: 'private' },
      { type: 'agent-channel', platform: 'dingtalk', sourceType: 'private' },
    ];
    for (const scenario of scenarios) {
      expect(buildCliToolsAppend(scenario)).toContain('<myagents-cli-record>');
    }
  });

  it('omits Record capture from group channels and background scenarios', () => {
    const scenarios: InteractionScenario[] = [
      { type: 'im', platform: 'telegram', sourceType: 'group' },
      { type: 'im', platform: 'feishu', sourceType: 'group' },
      { type: 'agent-channel', platform: 'dingtalk', sourceType: 'group' },
      { type: 'cron', taskId: 'task-1', intervalMinutes: 5, aiCanExit: true },
      { type: 'registeredAgent', platform: 'space', spaceId: 'space-1', registeredAgentId: 'agent-1' },
    ];
    for (const scenario of scenarios) {
      const text = buildCliToolsAppend(scenario);
      expect(text).not.toContain('<myagents-cli-record>');
      expect(text).not.toContain('myagents record create');
      if (scenario.type === 'im' || scenario.type === 'agent-channel') {
        expect(text).not.toContain('<myagents-cli-im-media>');
      }
    }
  });

  it('does not inject official image understanding by default', () => {
    const text = buildCliToolsAppend({ type: 'desktop' });

    expect(text).not.toContain('<myagents-cli-vision>');
  });

  it('injects official image understanding when the session enables it', () => {
    const text = buildCliToolsAppend(
      { type: 'desktop' },
      { enabledOfficialToolIds: [IMAGE_UNDERSTANDING_TOOL_ID] },
    );

    expect(text).toContain('<myagents-cli-vision>');
    expect(text).toContain('myagents vision analyze');
    expect(text).toContain('--prompt-file');
    expect(text).toContain('[Unsupported Image]');
    expect(text).toContain('myagents vision --help');
    expect(text).toContain('shell-sensitive');
    expect(text).toContain('user-provided');
  });

  it('injects only the thin speech discovery hint when the session authorizes it', () => {
    const text = buildCliToolsAppend(
      { type: 'desktop' },
      { enabledOfficialToolIds: [SPEECH_RECOGNITION_TOOL_ID] },
    );

    expect(text).toContain('<myagents-cli-speech>');
    expect(text).toContain('myagents-speech-recognition');
    expect(text).toContain('myagents speech --help');
    expect(text).toContain('automatically binds');
    expect(text).not.toContain('myagents speech transcribe --file');
  });
});
