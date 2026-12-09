import { i18n } from '@/i18n';
import type { InitialMessage } from '@/features/chat/tabContract';

export interface PreparedDesktopSession {
  newSessionId: string;
  workspacePath?: string;
  initialMessage?: InitialMessage;
  finishBirth?: (accepted: boolean) => Promise<void>;
}

export type OpenPublishedSession = (sourceSessionId: string, target: PreparedDesktopSession) => Promise<boolean>;
export type PrepareNewDesktopSession = (sourceSessionId: string) => Promise<PreparedDesktopSession>;

export async function transitionDesktopSession(
  sourceSessionId: string,
  prepare: PrepareNewDesktopSession,
  open: OpenPublishedSession,
  reportError: (message: string) => void,
): Promise<boolean> {
  try {
    const target = await prepare(sourceSessionId);
    let accepted = false;
    try {
      accepted = await open(sourceSessionId, target);
      return accepted;
    } finally {
      if (!accepted) await target.finishBirth?.(false);
    }
  } catch (error) {
    console.error('[Chat] Desktop session transition failed:', error);
    reportError(String(i18n.t('chat:shell.toasts.newConversationFailed')));
    return false;
  }
}
