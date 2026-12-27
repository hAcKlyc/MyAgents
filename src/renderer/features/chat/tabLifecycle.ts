import type { ChatTab } from '@/features/chat/tabContract';
import type { TabLifecycleAdapter } from '@/tab-workspace/useTabCloseController';

interface ChatLifecycleDependencies {
  isGenerating: (tabId: string) => boolean;
  flushFileEdits?: (tabId: string) => Promise<boolean>;
  startBackgroundCompletion: (sessionId: string) => Promise<{ started: boolean }>;
  stopSseProxy: (tabId: string) => Promise<unknown>;
  releaseTabSession: (sessionId: string, tabId: string) => Promise<unknown>;
  stopLegacyTabSidecar: (tabId: string) => Promise<unknown>;
  notifyBackgroundContinuation: (tab: ChatTab) => void;
  notifyHandoffFailed: () => void;
  log: (message: string, error?: unknown) => void;
}

export function createChatTabLifecycle({
  isGenerating,
  flushFileEdits,
  startBackgroundCompletion,
  stopSseProxy,
  releaseTabSession,
  stopLegacyTabSidecar,
  notifyBackgroundContinuation,
  notifyHandoffFailed,
  log,
}: ChatLifecycleDependencies): TabLifecycleAdapter<ChatTab> {
  return {
    prepareClose: async tab => {
      if (flushFileEdits && !await flushFileEdits(tab.id)) return 'blocked';
      if (!tab.sessionId) return 'allow';
      let handoff;
      try {
        handoff = await startBackgroundCompletion(tab.sessionId);
      } catch (error) {
        log(`[App] Failed to verify background handoff for tab ${tab.id}`, error);
        notifyHandoffFailed();
        return 'blocked';
      }
      // The editor and composer remain interactive while the host probes the Sidecar.
      if (flushFileEdits && !await flushFileEdits(tab.id)) return 'blocked';
      if (handoff.started) return { onDetached: () => notifyBackgroundContinuation(tab) };
      if (!tab.isGenerating && isGenerating(tab.id)) {
        notifyHandoffFailed();
        return 'blocked';
      }
      return 'allow';
    },
    afterDetach: tab => detachChatTabResources(tab, {
      stopSseProxy, releaseTabSession, stopLegacyTabSidecar, log,
    }),
  };
}

/** Called after the close or native replacement owner has handled handoff. */
export async function detachChatTabResources(
  tab: Pick<ChatTab, 'id' | 'sessionId'> & Partial<Pick<ChatTab, 'agentDir'>>,
  { stopSseProxy, releaseTabSession, stopLegacyTabSidecar, log }:
    Pick<ChatLifecycleDependencies, 'stopSseProxy' | 'releaseTabSession' | 'stopLegacyTabSidecar' | 'log'>,
): Promise<void> {
  try {
    await stopSseProxy(tab.id);
    if (tab.sessionId) {
      try {
        await releaseTabSession(tab.sessionId, tab.id);
      } catch (error) {
        log(`[App] Error releasing session sidecar for tab ${tab.id}`, error);
        void stopLegacyTabSidecar(tab.id);
      }
    } else if (tab.agentDir) {
      void stopLegacyTabSidecar(tab.id);
    }
  } catch (error) {
    log(`[App] Background cleanup error for tab ${tab.id}`, error);
  }
}
