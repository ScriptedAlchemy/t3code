import { type SettledAsyncResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { UnconfirmedSideChatFork } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import {
  CommandId,
  MessageId,
  ThreadId,
  isRuntimeModeAbove,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import { uuidv4 } from "../lib/uuid";
import {
  type ComposerDraft,
  getComposerDraftSnapshot,
  saveSideMessage,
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

/** Only the retry uses these settings. A narrower live choice caps the saved permissions. */
export function sideSendDraft(draft: ComposerDraft, threadMode?: RuntimeMode): ComposerDraft {
  const saved = shownMessage(draft)?.draft;
  if (!saved) return draft;
  const current = draft.runtimeMode ?? threadMode;
  return {
    ...saved,
    modelSelection: draft.modelSelection ?? saved.modelSelection,
    interactionMode: draft.interactionMode ?? saved.interactionMode,
    runtimeMode:
      saved.runtimeMode && isRuntimeModeAbove(saved.runtimeMode, current)
        ? current
        : saved.runtimeMode,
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
  const makeIds = (shown?: SentSideMessage, reusable?: UnconfirmedSideChatFork | null) => ({
    targetThreadId: shown?.targetThreadId ?? reusable?.targetThreadId ?? ThreadId.make(uuidv4()),
    forkCommandId: shown?.forkCommandId ?? reusable?.commandId ?? CommandId.make(uuidv4()),
    commandId: shown?.commandId ?? CommandId.make(uuidv4()),
    messageId: shown?.messageId ?? MessageId.make(uuidv4()),
  });
  const { sentSideMessages: _messages, freshContext: _clear, ...draft } = sideSendDraft(live);
  let ids = makeIds(shown, reusable);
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
      sentBefore: shown !== undefined || reusable != null,
      replaceIds: async () => {
        const previous = message;
        ids = makeIds();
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
