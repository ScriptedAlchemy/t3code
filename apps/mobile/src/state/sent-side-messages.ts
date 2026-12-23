import { type SettledAsyncResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { UnconfirmedSideChatFork } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import type { RuntimeMode } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import {
  type ComposerDraft,
  getComposerDraftSnapshot,
  newSideMessageIds,
  saveSideMessage,
  sideMessageRuntimeMode,
  settleSentSideMessage,
  type SentSideMessage,
  type SideMessageIds,
} from "./use-composer-drafts";

export interface SideMessageAttempt {
  readonly ids: SideMessageIds;
  readonly sentBefore: boolean;
  readonly replaceIds: () => Promise<boolean>;
}

const shownMessage = (draft: ComposerDraft) =>
  draft.sentSideMessages?.find(({ status }) => status === "shown");

export function sideSendDraft(draft: ComposerDraft, threadMode?: RuntimeMode): ComposerDraft {
  const saved = shownMessage(draft)?.draft;
  if (!saved) return draft;
  const current = draft.runtimeMode ?? threadMode;
  return {
    ...saved,
    runtimeMode: sideMessageRuntimeMode(saved.runtimeMode, current),
  };
}

const SAVE_TIMEOUT_MS = 5_000;

async function saveBeforeSending(
  draftKey: string,
  message: SentSideMessage,
  previous?: SentSideMessage,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), SAVE_TIMEOUT_MS);
    });
    return await Promise.race([saveSideMessage(draftKey, message, previous), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export async function sendSideMessage(input: {
  readonly draftKey: string;
  readonly settings: Required<
    Pick<ComposerDraft, "modelSelection" | "runtimeMode" | "interactionMode">
  >;
  readonly reusable?: UnconfirmedSideChatFork | null;
  readonly send: (attempt: SideMessageAttempt) => Promise<boolean>;
}): Promise<SettledAsyncResult<boolean, unknown>> {
  const { draftKey, settings, reusable } = input;
  const live = getComposerDraftSnapshot(draftKey);
  const shown = shownMessage(live);
  const { sentSideMessages: _messages, freshContext: _clear, ...draft } = sideSendDraft(live);
  let ids: SideMessageIds;
  if (shown) {
    const { targetThreadId, forkCommandId, commandId, messageId } = shown;
    ids = { targetThreadId, forkCommandId, commandId, messageId };
  } else {
    ids = newSideMessageIds();
    if (reusable)
      ids = { ...ids, targetThreadId: reusable.targetThreadId, forkCommandId: reusable.commandId };
  }
  let message: SentSideMessage = { ...ids, status: "sending", draft: { ...draft, ...settings } };
  if (!(await saveBeforeSending(draftKey, message).catch(() => false))) {
    settleSentSideMessage(draftKey, ids.messageId, false, message);
    return AsyncResult.failure(Cause.fail({ _tag: "SideMessageNotSaved" }));
  }
  const started = await settlePromise(() =>
    input.send({
      get ids() {
        return ids;
      },
      sentBefore: shown ? !shown.edited : reusable != null,
      replaceIds: async () => {
        const previous = message;
        ids = newSideMessageIds();
        message = { ...previous, ...ids };
        return saveBeforeSending(draftKey, message, previous).catch(() => false);
      },
    }),
  );
  settleSentSideMessage(
    draftKey,
    ids.messageId,
    AsyncResult.isSuccess(started) && started.value,
    message,
  );
  return started;
}
