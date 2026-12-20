import { useLayoutEffect, useRef, type RefObject } from "react";
import type { SimpleChatInputHandle } from "@/components/chat-input/types";
import { isPendingSessionId } from "../../shared/constants";

/** Composer annotations belong to its conversation, while visible text may be
 * kept as a draft. A pending→real birth keeps the original conversation. */
export function useChatDraftScope(
  sessionId: string | null,
  discussionId: string | undefined,
  input: RefObject<Pick<SimpleChatInputHandle, "clearQueryContext"> | null>,
  restoringInitialHistory: boolean,
) {
  const previous = useRef({ sessionId, discussionId });
  useLayoutEffect(() => {
    const old = previous.current;
    const discussionChanged = old.discussionId !== discussionId;
    // An explicit new conversation restores its own history even when the
    // previous one was still pending. An SSE birth keeps the original draft.
    const sameBirth = old.sessionId && isPendingSessionId(old.sessionId) &&
      sessionId && !isPendingSessionId(sessionId) && !restoringInitialHistory;
    if (discussionChanged || (old.sessionId !== sessionId && !sameBirth))
      input.current?.clearQueryContext();
    previous.current = { sessionId, discussionId };
  }, [sessionId, discussionId, input, restoringInitialHistory]);
}
