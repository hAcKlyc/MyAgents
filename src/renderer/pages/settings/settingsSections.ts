export type SettingsSection =
  | 'general'
  | 'proxy'
  | 'external-cli'
  | 'shortcuts'
  | 'providers'
  | 'mcp'
  | 'skills'
  | 'sub-agents'
  | 'plugins'
  | 'agent'
  | 'usage-stats'
  | 'desktop-pet'
  | 'about'
  | 'developer';

export const VALID_SECTIONS: SettingsSection[] = [
  'general',
  'proxy',
  'external-cli',
  'shortcuts',
  'providers',
  'mcp',
  'skills',
  'sub-agents',
  'plugins',
  'agent',
  'usage-stats',
  'desktop-pet',
  'about',
  'developer',
];

export const MYAGENTS_GITHUB_URL = 'https://github.com/hAcKlyc/MyAgents';
export const MYAGENTS_SOURCE_CODE_URL = MYAGENTS_GITHUB_URL;
export const MYAGENTS_RELEASES_URL = `${MYAGENTS_GITHUB_URL}/releases`;
