import { normalizeWorkspacePathIdentity } from '../../shared/workspacePath';

export const GLOBAL_SIDEBAR_PREFERENCE_KEY = 'myagents.globalSidebar.v1';
export const LEGACY_AUTOMATION_HISTORY_KEY = 'myagents.launcher.showAutomationHistorySessions';
export const GLOBAL_SIDEBAR_DEFAULT_WIDTH = 256;
export const GLOBAL_SIDEBAR_MIN_WIDTH = 224;
export const GLOBAL_SIDEBAR_MAX_WIDTH = 480;

export function normalizeGlobalSidebarWidth(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(GLOBAL_SIDEBAR_MAX_WIDTH, Math.max(GLOBAL_SIDEBAR_MIN_WIDTH, Math.round(value)))
    : GLOBAL_SIDEBAR_DEFAULT_WIDTH;
}

export type GlobalSidebarPreferredMode = 'expanded' | 'rail';

export const DEFAULT_NAV_ORDER = ['tasks', 'capabilities', 'agentnetwork', 'more', 'records', 'space', 'bot', 'teamai'] as const;
export type NavId = typeof DEFAULT_NAV_ORDER[number];

export function normalizeNavOrder(raw: unknown): NavId[] {
  if (!Array.isArray(raw) || !raw.includes('more')) return [...DEFAULT_NAV_ORDER];
  const ids = new Set<NavId>(raw.filter(id => DEFAULT_NAV_ORDER.includes(id)));
  if (ids.size < 2) return [...DEFAULT_NAV_ORDER];
  return [...new Set([...ids, ...DEFAULT_NAV_ORDER])];
}

// Hidden conditional entries keep their slots when the visible rows are reordered.
export function moveNavItem(order: NavId[], visible: NavId[], from: number, to: number) {
  if (from === to || !visible[from] || !visible[to]) return order;
  const moved = [...visible];
  moved.splice(to, 0, ...moved.splice(from, 1));
  let index = 0;
  return order.map(id => visible.includes(id) ? moved[index++] : id);
}

export const SESSION_SORTS = ['recent', 'nameAsc', 'nameDesc', 'createdDesc', 'createdAsc'] as const;
export type SessionSort = typeof SESSION_SORTS[number];

export interface GlobalSidebarPreferenceV1 {
  navOrder?: NavId[];
  version: 1;
  preferredMode: GlobalSidebarPreferredMode;
  expandedWidth: number;
  expandedWorkspaceKeys: string[];
  hasSeededDefaultExpansion: boolean;
  showAutomationSessions: boolean;
  sessionView: 'all' | 'favorites';
  sessionSort: SessionSort;
}

export const DEFAULT_GLOBAL_SIDEBAR_PREFERENCE: GlobalSidebarPreferenceV1 = {
  version: 1,
  preferredMode: 'expanded',
  expandedWidth: GLOBAL_SIDEBAR_DEFAULT_WIDTH,
  expandedWorkspaceKeys: [],
  hasSeededDefaultExpansion: false,
  showAutomationSessions: false,
  sessionView: 'all',
  sessionSort: 'recent',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeWorkspaceKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keys = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue;
    keys.add(normalizeWorkspacePathIdentity(candidate));
  }
  return [...keys];
}

export function parseGlobalSidebarPreference(value: unknown): GlobalSidebarPreferenceV1 | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (value.preferredMode !== 'expanded' && value.preferredMode !== 'rail') return null;
  if (typeof value.hasSeededDefaultExpansion !== 'boolean') return null;

  return {
    version: 1,
    ...(value.navOrder !== undefined && { navOrder: normalizeNavOrder(value.navOrder) }),
    preferredMode: value.preferredMode,
    expandedWidth: normalizeGlobalSidebarWidth(value.expandedWidth),
    expandedWorkspaceKeys: normalizeWorkspaceKeys(value.expandedWorkspaceKeys),
    hasSeededDefaultExpansion: value.hasSeededDefaultExpansion,
    showAutomationSessions: typeof value.showAutomationSessions === 'boolean'
      ? value.showAutomationSessions
      : false,
    sessionSort: SESSION_SORTS.find(sort => sort === value.sessionSort) ?? 'recent',
    sessionView: value.sessionView === 'favorites' ? 'favorites' : 'all',
  };
}

export function loadGlobalSidebarPreference(storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): GlobalSidebarPreferenceV1 {
  try {
    return readGlobalSidebarPreference(storage ?? window.localStorage);
  } catch (error) {
    console.warn('[GlobalSidebar] Failed to read sidebar preference:', error);
    return { ...DEFAULT_GLOBAL_SIDEBAR_PREFERENCE };
  }
}

function readGlobalSidebarPreference(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): GlobalSidebarPreferenceV1 {
  const raw = storage.getItem(GLOBAL_SIDEBAR_PREFERENCE_KEY);
  if (raw) {
    try {
      const parsed = parseGlobalSidebarPreference(JSON.parse(raw));
      if (parsed) return parsed;
      console.warn('[GlobalSidebar] Ignoring unsupported sidebar preference');
    } catch (error) {
      console.warn('[GlobalSidebar] Ignoring malformed sidebar preference:', error);
    }
  }

  const legacyAutomation = storage.getItem(LEGACY_AUTOMATION_HISTORY_KEY);
  const migrated: GlobalSidebarPreferenceV1 = {
    ...DEFAULT_GLOBAL_SIDEBAR_PREFERENCE,
    showAutomationSessions: legacyAutomation === 'true',
  };
  try {
    storage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify(migrated));
    if (legacyAutomation !== null) storage.removeItem(LEGACY_AUTOMATION_HISTORY_KEY);
  } catch (error) {
    console.warn('[GlobalSidebar] Failed to persist migrated sidebar preference:', error);
  }
  return migrated;
}

export function saveGlobalSidebarPreference(
  storage: Pick<Storage, 'setItem'>,
  preference: GlobalSidebarPreferenceV1,
): boolean {
  try {
    storage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify(preference));
    return true;
  } catch (error) {
    console.warn('[GlobalSidebar] Failed to persist sidebar preference:', error);
    return false;
  }
}

export function seedDefaultWorkspaceExpansion(
  preference: GlobalSidebarPreferenceV1,
  defaultWorkspacePath: string | null | undefined,
  validWorkspacePaths: readonly string[],
): GlobalSidebarPreferenceV1 {
  if (preference.hasSeededDefaultExpansion || !defaultWorkspacePath) return preference;
  const defaultKey = normalizeWorkspacePathIdentity(defaultWorkspacePath);
  const validKeys = new Set(validWorkspacePaths.map(normalizeWorkspacePathIdentity));
  if (!validKeys.has(defaultKey)) return preference;
  return {
    ...preference,
    expandedWorkspaceKeys: [...new Set([...preference.expandedWorkspaceKeys, defaultKey])],
    hasSeededDefaultExpansion: true,
  };
}

export function pruneRemovedWorkspaceKeys(
  preference: GlobalSidebarPreferenceV1,
  validWorkspacePaths: readonly string[],
): GlobalSidebarPreferenceV1 {
  const validKeys = new Set(validWorkspacePaths.map(normalizeWorkspacePathIdentity));
  const expandedWorkspaceKeys = preference.expandedWorkspaceKeys.filter((key) => validKeys.has(key));
  if (expandedWorkspaceKeys.length === preference.expandedWorkspaceKeys.length) return preference;
  return { ...preference, expandedWorkspaceKeys };
}

export function resolveGlobalSidebarMode(
  preferredMode: GlobalSidebarPreferredMode,
  forceRail: boolean,
): GlobalSidebarPreferredMode {
  return forceRail ? 'rail' : preferredMode;
}
