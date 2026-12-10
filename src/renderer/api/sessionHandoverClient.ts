/** Desktop Session replacement and explicit Channel handover commands. */

import { isTauriEnvironment } from '@/utils/browserMock';
import type { PrimaryRuntimeSelection } from './primarySessionClient';

let cachedInvoke: typeof import('@tauri-apps/api/core').invoke | null = null;

async function getInvoke() {
    if (!cachedInvoke) {
        const { invoke } = await import('@tauri-apps/api/core');
        cachedInvoke = invoke;
    }
    return cachedInvoke;
}

type NewDesktopSessionResult =
    | { kind: 'primary'; sessionId: string }
    | { kind: 'ordinary'; workspacePath: string | null; workspaceProjectId: string | null };

export async function newDesktopSession(args: {
    oldSessionId: string;
    tabId: string;
    newChat: { expectedPrimary: boolean; runtimeSelection?: PrimaryRuntimeSelection };
}): Promise<NewDesktopSessionResult> {
    if (!isTauriEnvironment()) throw new Error('New conversations require the desktop Session lifecycle');
    const invoke = await getInvoke();
    return invoke<NewDesktopSessionResult>('cmd_new_desktop_session', args);
}

export interface HandoverArgs {
    /** Session id currently in the desktop tab — this is the session that will become channel-bound */
    sessionId: string;
    agentId: string;
    channelId: string;
    /** Exact peer chat target, e.g. `agent:{agentId}:feishu:group:{chatId}` */
    sessionKey?: string;
    /** Workspace path of the desktop session — must match the Agent's workspacePath */
    workspacePath: string;
}

export interface HandoverResult {
    ok: boolean;
    /** sessionKey assigned to the new binding (caller can use to display) */
    sessionKey: string;
    /** Whether the IM notification reached the channel */
    notified: boolean;
    /** Whether peer-session binding was durably projected to channel state */
    statePersisted?: boolean;
    /** Optional management warning, e.g. binding changed in memory but state persistence failed */
    warning?: string;
}

/**
 * Bind a desktop session to an IM channel. The channel's previous bound
 * session (if any) is replaced — old session is released from the
 * `Agent` Sidecar owner, target session gains the `Agent` owner.
 *
 * Channel adapter sends a notification message to the chat.
 */
export async function handoverSessionToChannel(args: HandoverArgs): Promise<HandoverResult> {
    if (!isTauriEnvironment()) {
        throw new Error('Handover is only available in Tauri environment');
    }
    const invoke = await getInvoke();
    return invoke<HandoverResult>('cmd_handover_session_to_channel', {
        sessionId: args.sessionId,
        agentId: args.agentId,
        channelId: args.channelId,
        sessionKey: args.sessionKey,
        workspacePath: args.workspacePath,
    });
}
