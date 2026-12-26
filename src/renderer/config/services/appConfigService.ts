// AppConfig core — load, save, atomicModify, migration, availableProviders, selfAwareness
import { join } from '@tauri-apps/api/path';

import {
    type AppConfig,
    DEFAULT_CONFIG,
    type Project,
    normalizeClaudeTranscriptCleanupPeriodDays,
    normalizeMarkdownReadingSize,
} from '../types';
export { mergePresetCustomModels } from '../../../shared/config-types';
import {
    isBrowserDevMode,
    withConfigLock,
    ensureConfigDir,
    getConfigDir,
    CONFIG_FILE,
    safeLoadJson,
    loadJsonForUpdate,
} from './configStore';
import {
    mockLoadConfig,
    mockSaveConfig,
} from '@/utils/browserMock';
import { normalizeStringifiedJsonFields, promoteAgentMcpJsonToGlobal } from './configNormalize';
import { workspacePathsEqual } from '../../../shared/workspacePath';
import { type ImBotConfig, DEFAULT_IM_BOT_CONFIG } from '../../../shared/types/im';
import { normalizeUiLanguage } from '../../../shared/i18n';
import { normalizeThemeConfigRecord } from '../../../shared/theme';
// Agent migration is triggered from ConfigProvider after both config + projects are loaded
import { isDebugMode } from '@/utils/debug';

// ============= Validation =============

function isValidAppConfig(data: unknown): data is AppConfig {
    return data !== null && typeof data === 'object' && !Array.isArray(data);
}

// Rust owns this private credential envelope. It must never enter the ordinary
// Renderer AppConfig projection, where unrelated settings consumers and React
// dev tooling could observe it. Writes preserve the latest on-disk envelope
// under the same config lock below.
const PRIVATE_EXTERNAL_CLI_CONFIG_KEY = 'externalCliAccess';

function omitPrivateConfigEnvelope(config: AppConfig): AppConfig {
    const projected = { ...config } as AppConfig & Record<string, unknown>;
    delete projected[PRIVATE_EXTERNAL_CLI_CONFIG_KEY];
    return projected;
}

// ============= cronNotifications → osNotifications Migration =============
//
// Pre-0.2.14 the master notification toggle was named `cronNotifications`
// but only 1 of 6 trigger sites was actually cron-related (it was a
// decorative toggle that no code path read). 0.2.14 renamed the field to
// `osNotifications` AND made it functional. Without this migration, users
// who deliberately set `cronNotifications: false` would silently get the
// new default (true) — they'd start receiving notifications they expected
// to be off. Mirror the legacy value into the new field so opt-out is
// preserved across the rename.
//
// Each disk read may still contain the legacy field until the next real write.
export function migrateOsNotificationsField(config: AppConfig): AppConfig {
    const raw = config as unknown as Record<string, unknown>;
    if (typeof raw.cronNotifications === 'boolean' && typeof raw.osNotifications !== 'boolean') {
        raw.osNotifications = raw.cronNotifications;
    }
    delete raw.cronNotifications;
    return config;
}

// ============= IM Bot Migration =============

export function migrateImBotConfig(config: AppConfig): AppConfig {
    if (config.imBotConfig && !config.imBotConfigs) {
        const legacy = config.imBotConfig;
        const migrated: ImBotConfig = {
            ...DEFAULT_IM_BOT_CONFIG,
            ...legacy,
            id: legacy.id || crypto.randomUUID(),
            name: legacy.name || 'Telegram Bot',
            platform: legacy.platform || 'telegram',
            setupCompleted: true,
        };
        config.imBotConfigs = [migrated];
        delete config.imBotConfig;
        // Cross-review (#0.2.29) — IN-MEMORY ONLY (see migrateOsNotificationsField):
        // this also runs inside loadAppConfig, so a fire-and-forget save races
        // atomicModifyConfig's withConfigLock and clobbers the modifier write.
        // Disk heals on the next real config write.
    }
    return config;
}

function normalizeDeveloperSettings(config: AppConfig): AppConfig {
    config.uiLanguage = normalizeUiLanguage(config.uiLanguage);
    config.markdownReadingSize = normalizeMarkdownReadingSize(config.markdownReadingSize);
    config.claudeTranscriptCleanupPeriodDays = normalizeClaudeTranscriptCleanupPeriodDays(
        config.claudeTranscriptCleanupPeriodDays,
    );
    return config;
}

export function migrateUiLanguageField(config: AppConfig): AppConfig {
    const raw = config as unknown as Record<string, unknown>;
    if (!('uiLanguage' in raw)) {
        config.uiLanguage = 'zh-CN';
        return config;
    }
    config.uiLanguage = normalizeUiLanguage(raw['uiLanguage']);
    return config;
}

function normalizeLoadedConfig(config: AppConfig, defaults?: AppConfig): AppConfig {
    const normalized = omitPrivateConfigEnvelope({ ...defaults, ...normalizeThemeConfigRecord(config) });
    normalizeStringifiedJsonFields(normalized);
    promoteAgentMcpJsonToGlobal(normalized);
    return normalizeDeveloperSettings(normalized);
}

export async function ensureManagedCodexProviderDevGateDefault(): Promise<void> {
    if (isBrowserDevMode()) {
        const stored = localStorage.getItem('myagents:config');
        const latest = stored === null ? {} : JSON.parse(stored);
        if (!isValidAppConfig(latest)) throw new Error('Invalid stored configuration');
        if (Object.prototype.hasOwnProperty.call(latest, 'managedCodexProviderDevGate')) {
            return;
        }
        const normalized = normalizeThemeConfigRecord(latest);
        localStorage.setItem('myagents:config', JSON.stringify({
            ...normalized,
            managedCodexProviderDevGate: true,
        }));
        return;
    }

    await withConfigLock(async () => {
        const { value, save } = await loadJsonForUpdate<Partial<AppConfig>>(CONFIG_FILE, isValidAppConfig);
        const latest = value ?? {};
        if (Object.prototype.hasOwnProperty.call(latest, 'managedCodexProviderDevGate')) {
            return;
        }
        const normalized = normalizeThemeConfigRecord(latest);
        await save({
            ...normalized,
            managedCodexProviderDevGate: true,
        });
    });
}

// ============= Load / Save =============

// Migrations must run on the disk fields before defaults mask legacy values.
function projectAppConfig(raw: AppConfig | null): AppConfig {
    const defaults = { ...DEFAULT_CONFIG, showDevTools: isDebugMode() };
    if (!raw) return normalizeLoadedConfig(defaults);
    const migrated = migrateOsNotificationsField(migrateUiLanguageField({ ...raw }));
    return migrateImBotConfig(normalizeLoadedConfig(migrated, defaults));
}

export async function loadAppConfig(): Promise<AppConfig> {
    if (isBrowserDevMode()) {
        const loaded = mockLoadConfig();
        return projectAppConfig(Object.keys(loaded).length ? loaded : null);
    }
    try {
        await ensureConfigDir();
        const path = await join(await getConfigDir(), CONFIG_FILE);
        return projectAppConfig(await safeLoadJson(path, isValidAppConfig));
    } catch (error) {
        console.error('[configService] Failed to load app config:', error);
        return projectAppConfig(null);
    }
}

export { CONFIG_CHANGED_EVENT, notifyConfigChanged, type ConfigChangeNotification } from './configEvents';
import { notifyConfigChanged, type ConfigChangeNotification } from './configEvents';

/**
 * Atomically read-modify-write the app config.
 *
 * On a real write (modifier produced a diff), normally fires
 * CONFIG_CHANGED_EVENT so ConfigProvider re-syncs its React state and effects
 * keyed on config fields (e.g. Chat's MCP push) re-run with the new values.
 * Composite multi-file transactions pass `notification: 'deferred'` and
 * publish once after every disk half reaches its final state. Idempotent writes
 * (before === after) do NOT fire the event — keeps the refresh cost
 * proportional to actual change.
 */
export async function atomicModifyConfig(
    modifier: (config: AppConfig) => AppConfig | Promise<AppConfig>,
    options: { notification: ConfigChangeNotification } = { notification: 'immediate' },
): Promise<AppConfig> {
    if (isBrowserDevMode()) {
        const latest = await loadAppConfig();
        const before = JSON.stringify(latest);
        const modified = await modifier(latest);
        normalizeStringifiedJsonFields(modified);
        mockSaveConfig(modified);
        if (JSON.stringify(modified) !== before && options.notification === 'immediate') {
            notifyConfigChanged('atomicModifyConfig');
        }
        return modified;
    }
    const result = await withConfigLock(async () => {
        const { value, save } = await loadJsonForUpdate(CONFIG_FILE, isValidAppConfig);
        const latest = projectAppConfig(value);
        const before = JSON.stringify(latest);
        const modified = await modifier(latest);
        normalizeStringifiedJsonFields(modified);
        if (JSON.stringify(modified) === before) {
            return { config: modified, changed: false };
        }
        // Preserve Rust-owned fields from the same locked read, outside the modifier.
        const envelope = (value as (AppConfig & Record<string, unknown>) | null)?.[PRIVATE_EXTERNAL_CLI_CONFIG_KEY];
        await save({
            ...normalizeLoadedConfig(modified),
            ...(envelope === undefined ? {} : { [PRIVATE_EXTERNAL_CLI_CONFIG_KEY]: envelope }),
        });
        return { config: modified, changed: true };
    });
    if (result.changed && options.notification === 'immediate') {
        notifyConfigChanged('atomicModifyConfig');
    }
    return result.config;
}

// ============= Self-Awareness Workspace (Bug Report) =============

/**
 * Ensure ~/.myagents is registered as an internal project. Called on-demand when user triggers bug report.
 *
 * Accepts ConfigProvider's wrapped actions (addProject/patchProject) so that both disk AND React state
 * are updated. Calling projectService directly would only write to disk, leaving ConfigProvider stale.
 */
export async function ensureSelfAwarenessWorkspace(
    projects: Project[],
    addProject: (path: string) => Promise<Project>,
    patchProject: (id: string, updates: Partial<Omit<Project, 'id'>>) => Promise<void>,
): Promise<Project | null> {
    if (isBrowserDevMode()) return null;
    try {
        const dir = await getConfigDir();
        let project = projects.find(p => workspacePathsEqual(p.path, dir));
        if (!project) {
            project = await addProject(dir);
        }
        if (project && !project.internal) {
            await patchProject(project.id, { internal: true, name: 'MyAgents 诊断' });
            // patchProject updates both disk and React state; use the patched fields locally
            project = { ...project, internal: true, name: 'MyAgents 诊断' };
        }
        return project ?? null;
    } catch (err) {
        console.warn('[configService] ensureSelfAwarenessWorkspace failed:', err);
        return null;
    }
}
