import { type SettledAsyncResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { uuidv4 } from "../lib/uuid";
import {
  appendComposerDraftAttachments,
  clearComposerDraftContent,
  type ComposerDraft,
  composerDraftHasContent,
  flushComposerDrafts,
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  scheduleUnusedComposerAttachmentCleanup,
  showSentSideMessage,
  type SideMessageIds,
  updateSentSideMessage,
} from "./use-composer-drafts";

export interface SideMessageAttempt {
  readonly ids: SideMessageIds;
  /** An earlier run or attempt used these ids, so the server may have the message. */
  readonly sentBefore: boolean;
  /** The side chat it goes to changed: an earlier one is reused, or was no use. */
  readonly onTarget: (target: Pick<SideMessageIds, "targetThreadId" | "forkCommandId">) => void;
  /** The server refused the message itself, so its ids are used up. */
  readonly onRefused: () => void;
}

const findMessage = (draftKey: string, messageId: MessageId) =>
  getComposerDraftSnapshot(draftKey).sentSideMessages?.find(
    (message) => message.messageId === messageId,
  );

/** The ids for the `/side` message in the draft: its own again if it came back unchanged. */
function beginSideMessage(draftKey: string) {
  const shown = getComposerDraftSnapshot(draftKey).sentSideMessages?.find(
    ({ status }) => status === "shown",
  );
  const ids = shown
    ? {
        targetThreadId: shown.targetThreadId,
        forkCommandId: shown.forkCommandId,
        commandId: shown.commandId,
        messageId: shown.messageId,
      }
    : {
        targetThreadId: ThreadId.make(uuidv4()),
        forkCommandId: CommandId.make(uuidv4()),
        commandId: CommandId.make(uuidv4()),
        messageId: MessageId.make(uuidv4()),
      };
  return { ids, sentBefore: shown !== undefined };
}

/** Puts a message's content back in the draft, after anything typed since. */
async function putBack(draftKey: string, { text, context, attachments }: ComposerDraft) {
  // Restore with uncapped append; a capped merge could drop attachments added meanwhile.
  // A failed disk write still leaves the merged draft in memory, and the append saves again.
  await mergeComposerDraftContent(draftKey, {
    text,
    ...(context ? { context } : {}),
    attachments: [],
  }).catch(() => undefined);
  appendComposerDraftAttachments(draftKey, attachments, { restore: true });
}

/**
 * Sends the draft as a `/side` message through `send`, which resolves false when its side chat did
 * not start. The message stays saved until the side chat has it, so an app killed meanwhile brings
 * it back.
 */
export async function sendSideMessage(input: {
  readonly draftKey: string;
  readonly settings: Required<
    Pick<ComposerDraft, "modelSelection" | "runtimeMode" | "interactionMode">
  >;
  readonly send: (attempt: SideMessageAttempt) => Promise<boolean>;
}): Promise<SettledAsyncResult<boolean, unknown>> {
  const { draftKey, settings } = input;
  const draft = getComposerDraftSnapshot(draftKey);
  const { ids, sentBefore } = beginSideMessage(draftKey);
  clearComposerDraftContent(draftKey, {
    deferAttachmentCleanup: true,
    sideMessage: { ...ids, settings },
  });
  // A killed app saves nothing. Its ids must be on disk before a side chat can have the message, or
  // the older saved draft would come back as a new one.
  await flushComposerDrafts().catch(() => undefined);
  let keepsIds = true;
  const started = await settlePromise(() =>
    input.send({
      ids,
      sentBefore,
      onTarget: (target) => updateSentSideMessage(draftKey, ids.messageId, target),
      onRefused: () => {
        keepsIds = false;
      },
    }),
  );
  if (AsyncResult.isSuccess(started) && started.value) {
    updateSentSideMessage(draftKey, ids.messageId, null);
    scheduleUnusedComposerAttachmentCleanup(draft.attachments);
    return started;
  }
  // Joined to what the user typed since, it is a new message.
  keepsIds &&= !composerDraftHasContent(getComposerDraftSnapshot(draftKey));
  await putBack(draftKey, draft);
  updateSentSideMessage(
    draftKey,
    ids.messageId,
    keepsIds ? { draft: getComposerDraftSnapshot(draftKey), status: "shown" } : null,
  );
  return started;
}

/**
 * Settles a message an earlier run left behind. `arrived` is whether its side chat has it, or null
 * when the server gave no answer.
 */
export async function settleSentSideMessage(
  draftKey: string,
  messageId: MessageId,
  arrived: boolean | null,
): Promise<void> {
  const message = findMessage(draftKey, messageId);
  if (!message || message.status === "sending") return;
  if (arrived) {
    if (message.status === "shown") clearComposerDraftContent(draftKey);
    else {
      updateSentSideMessage(draftKey, messageId, null);
      scheduleUnusedComposerAttachmentCleanup(message.draft.attachments);
    }
    return;
  }
  if (message.status === "shown" || showSentSideMessage(draftKey, message)) return;
  await putBack(draftKey, message.draft);
  updateSentSideMessage(draftKey, messageId, null);
}
