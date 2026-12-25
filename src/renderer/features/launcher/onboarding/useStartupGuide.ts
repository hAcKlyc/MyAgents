import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useConfig } from '@/hooks/useConfig';
import type { RendererAttachment } from '@/utils/mainRenderer';
import {
  AGENT_RUNTIME_DISTRIBUTION_POLICY,
  isRuntimeAllowedByDistribution,
  isRuntimeSelectorAvailable,
} from '../../../../shared/integrated-runtimes/distribution-policy';

const policy = AGENT_RUNTIME_DISTRIBUTION_POLICY;
export const supportsGuide =
  isRuntimeSelectorAvailable(policy) && isRuntimeAllowedByDistribution(policy, 'builtin');

interface Startup {
  attachment: RendererAttachment;
  /** null until both native routes and the opt-in tab restore decision have settled. */
  eligible: boolean | null;
  blocked: boolean;
  visible: boolean;
  activeTabId: string;
}

export interface GuideRequest {
  tabId: string;
  onVisible: () => void;
  close: () => void;
}

/** Only the main window decides whether to interrupt. A Launcher can be
 * mounted in the background, replaced, or opened many times per app run. */
export function useStartupGuide({ attachment, eligible, blocked, visible, activeTabId }: Startup) {
  const { config, updateConfig, isLoading, error } = useConfig();
  const [tabId, setTabId] = useState<string>();
  const [presented, setPresented] = useState(false);
  // A deep link or a different tab takes priority even if the welcome
  // chunk was still loading. Switching back must not revive the dialog.
  if (tabId && (activeTabId !== tabId || (!presented && eligible === false))) setTabId(undefined);
  const [focused, setFocused] = useState(() => document.hasFocus());
  const handled = useRef(false);
  const seeded = useRef(false);
  const candidate =
    supportsGuide &&
    !attachment.replacement &&
    (attachment.freshProfile || config.firstRunGuidePending === true);

  useEffect(() => {
    if (!candidate || handled.current) return;
    const sync = () => setFocused(document.hasFocus());
    window.addEventListener('focus', sync);
    window.addEventListener('blur', sync);
    sync();
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', sync);
    };
  }, [candidate, tabId]);

  const consume = useCallback(() => {
    if (handled.current) return;
    handled.current = true;
    if (candidate && (config.firstRunGuidePending || seeded.current)) {
      void updateConfig({ firstRunGuidePending: false }).catch((error) =>
        console.warn('[Onboarding] Could not dismiss persisted guide', error),
      );
    }
  }, [candidate, config.firstRunGuidePending, updateConfig]);

  useEffect(() => {
    if (!candidate || handled.current || isLoading || error || tabId) return;
    if (eligible === false) {
      consume();
      return;
    }
    // Normally the pristine profile itself is the one-shot signal. Persist
    // a pending invitation if the window starts hidden or cannot present yet.
    if (eligible === null || blocked || !visible || !focused) {
      if (attachment.freshProfile && !seeded.current && !config.firstRunGuidePending) {
        seeded.current = true;
        void updateConfig({ firstRunGuidePending: true }).catch((error) =>
          console.warn('[Onboarding] Could not defer welcome', error),
        );
      }
      return;
    }
    const frame = requestAnimationFrame(() => setTabId(activeTabId));
    return () => cancelAnimationFrame(frame);
  }, [
    activeTabId,
    attachment.freshProfile,
    blocked,
    candidate,
    config.firstRunGuidePending,
    consume,
    eligible,
    error,
    focused,
    isLoading,
    tabId,
    updateConfig,
    visible,
  ]);

  const replay = useCallback(
    (id: string) => {
      consume();
      setPresented(true);
      setTabId(id);
    },
    [consume],
  );
  const onVisible = useCallback(() => {
    consume();
    setPresented(true);
  }, [consume]);
  const close = useCallback(() => setTabId(undefined), []);
  const request = useMemo(
    () => (tabId && !blocked && (presented || (visible && focused)) ? { tabId, onVisible, close } : undefined),
    [blocked, close, focused, onVisible, presented, tabId, visible],
  );
  return { replay, request };
}
