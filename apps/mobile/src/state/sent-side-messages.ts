import { type SettledAsyncResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { UnconfirmedSideChatFork } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { CommandId, MessageId, ThreadId, type RuntimeMode } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import { uuidv4 } from "../lib/uuid";
import {
  type ComposerDraft,
  getComposerDraftSnapshot,
  saveSideMessage,
  sideMessageRuntimeMode,
  settleSentSideMessage,
  type SentSideMessage,
  type SideMessageIds,
} from "./use-composer-drafts";
import { sameSideQuestionContent, splitSideQuestionDraft } from "./side-question";

export interface SideMessageAttempt {
  readonly ids: SideMessageIds;
  readonly sentBefore: boolean;
  readonly replaceIds: () => Promise<boolean>;
}

const shownMessage = (draft: ComposerDraft) =>
  draft.sentSideMessages?.find(({ status }) => status === "shown");

/** A redirect answers the approval with the whole composer, including any newer text. */
export function sideSendDraft(
  draft: ComposerDraft,
  threadMode?: RuntimeMode,
  content: "question" | "composer" = "question",
): ComposerDraft {
  const shown = shownMessage(draft);
  const saved = shown?.draft;
  const current = draft.runtimeMode ?? threadMode;
  const withSideSettings = (base: ComposerDraft): ComposerDraft => {
    const settings = saved ?? draft;
    const runtimeMode = sideMessageRuntimeMode(settings.runtimeMode, current);
    return {
      ...base,
      ...(settings.modelSelection ? { modelSelection: settings.modelSelection } : {}),
      ...(settings.interactionMode ? { interactionMode: settings.interactionMode } : {}),
      ...(runtimeMode ? { runtimeMode } : {}),
    };
  };
  if (content === "composer") {
    return saved ? withSideSettings(draft) : draft;
  }
  const parts = splitSideQuestionDraft(draft, shown);
  if (!parts) return draft;
  return withSideSettings(parts.question);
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
  const makeIds = (saved?: SentSideMessage, fork?: UnconfirmedSideChatFork | null) => ({
    targetThreadId: saved?.targetThreadId ?? fork?.targetThreadId ?? ThreadId.make(uuidv4()),
    forkCommandId: saved?.forkCommandId ?? fork?.commandId ?? CommandId.make(uuidv4()),
    commandId: saved?.commandId ?? CommandId.make(uuidv4()),
    messageId: saved?.messageId ?? MessageId.make(uuidv4()),
  });
  const { sentSideMessages: _messages, freshContext: _clear, ...draft } = sideSendDraft(live);
  const sameQuestion = shown !== undefined && sameSideQuestionContent(draft, shown.draft);
  const reusableFork = shown === undefined ? reusable : null;
  let ids = makeIds(sameQuestion ? shown : undefined, reusableFork);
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
      sentBefore: sameQuestion || reusableFork != null,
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
