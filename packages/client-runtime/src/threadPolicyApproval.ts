import type { ThreadPolicyApprovalMessage } from "@t3tools/contracts/orchestrationV2";
import type { ThreadPolicyApproval } from "@t3tools/contracts/threadPolicy";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Schema from "effect/Schema";

import type { ThreadStructureTurnItem } from "./state/models.ts";

import type { ThreadPolicyApprovalClientState } from "./rpc/threadPolicyApprovals.ts";

const STATUS_LABELS = {
  pending: msg("Approval requested"),
  approved: msg("Approved"),
  declined: msg("Declined"),
  expired: msg("Expired"),
  cancelled: msg("Cancelled"),
  stale: msg("No longer available"),
} satisfies Record<ThreadPolicyApproval["status"], string>;

/** Whether a reset to another policy would leave an approval that can no longer be approved. */
export function hasPendingPolicyApproval(
  turnItems: ReadonlyArray<ThreadStructureTurnItem> | undefined,
): boolean {
  return (
    turnItems?.some(
      (item) => item.type === "system_notice" && item.policyApproval?.status === "pending",
    ) === true
  );
}

/** A held message as a card shows it: context chips by their labels, attachments by name. */
export function heldApprovalMessageDisplay(message: ThreadPolicyApprovalMessage) {
  return {
    text:
      message.text === ATTACHMENT_ONLY_BOOTSTRAP_PROMPT
        ? ""
        : replaceComposerContextReferences(message.text, (reference) => reference.label),
    attachmentNames: message.attachments.map((attachment) => attachment.name),
    /** An agent's message was never in this user's composer. */
    restorable: message.createdBy === "user",
  };
}

/** A held message with the approval it came from, which is what a repeated restore is known by. */
export type RestorableHeldMessage = ThreadPolicyApprovalMessage & {
  readonly approvalId: ThreadPolicyApproval["id"];
};

/** What restoring one held message put in a draft. Saved with the draft and cleared with it. */
export const RestoredHeldMessage = Schema.Struct({
  /** The approval it came from, or `rewind:` and the message's id for one put back by a rewind. */
  approvalId: Schema.String,
  /** Its text as the draft received it, or null when saved after the user deleted it. */
  text: Schema.NullOr(Schema.String),
  /** The draft's copies of its attachments, in the message's order. */
  attachmentIds: Schema.Array(Schema.String),
});
export type RestoredHeldMessage = typeof RestoredHeldMessage.Type;

export function withRestoredHeldMessage(
  restored: ReadonlyArray<RestoredHeldMessage> | undefined,
  entry: RestoredHeldMessage,
): ReadonlyArray<RestoredHeldMessage> {
  return [...(restored ?? []).filter(({ approvalId }) => approvalId !== entry.approvalId), entry];
}

/** Text without file chips, which leave with their files, or spacing an editor may change. */
const comparableLines = (text: string) =>
  replaceComposerContextReferences(text, ({ kind, source }) =>
    kind === "image" || kind === "file" ? " " : source,
  )
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");

const holdsLines = (draftLines: string, text: string) => {
  const lines = comparableLines(text);
  return lines === "" || `\n${draftLines}\n`.includes(`\n${lines}\n`);
};

/**
 * The records to save with a draft holding `text`, without restored words the user has deleted.
 * Only for saving: an open draft keeps its records whole, because an undo can bring the words back.
 */
export function withoutDeletedMessages(
  restored: ReadonlyArray<RestoredHeldMessage> | undefined,
  text: string,
): ReadonlyArray<RestoredHeldMessage> | undefined {
  if (restored === undefined || restored.length === 0) return restored;
  const draftLines = comparableLines(text);
  const deleted = restored.filter(
    (entry) => entry.text !== null && !holdsLines(draftLines, entry.text),
  );
  if (deleted.length === 0) return restored;
  return restored.flatMap((entry) =>
    !deleted.includes(entry)
      ? [entry]
      : entry.attachmentIds.length === 0
        ? []
        : [{ ...entry, text: null }],
  );
}

/**
 * What putting a held message back would still add to a draft. Only an earlier restore of the same
 * approval counts as already there, and only while what it added still is: its text as whole lines,
 * its attachments by id. Similar content from anywhere else is never taken for the message, since
 * a repeated message can be deleted but a dropped one goes unnoticed.
 */
export function heldMessageMissingFromDraft<Attachment extends { readonly id: string }>(
  message: Pick<RestorableHeldMessage, "approvalId" | "text" | "context" | "attachments">,
  draft: {
    readonly text: string;
    readonly attachments: ReadonlyArray<Attachment>;
    readonly restoredMessages?: ReadonlyArray<RestoredHeldMessage> | undefined;
  },
) {
  const earlier = draft.restoredMessages?.find(
    ({ approvalId }) => approvalId === message.approvalId,
  );
  /** The draft's own copy of each message attachment, or undefined where it has none. */
  const held = message.attachments.map((_, index) => {
    const id = earlier?.attachmentIds[index];
    return id === undefined
      ? undefined
      : draft.attachments.find((attachment) => attachment.id === id);
  });
  let text = message.text === ATTACHMENT_ONLY_BOOTSTRAP_PROMPT ? "" : message.text;
  const earlierText = earlier?.text ?? null;
  const hasText = earlierText !== null && holdsLines(comparableLines(draft.text), earlierText);
  if (hasText) {
    // Only files that are gone still need their chips.
    const missingIds = new Set<string>(
      message.attachments.flatMap(({ id }, index) => (held[index] === undefined ? [id] : [])),
    );
    const missingChips = new Set<string>(
      (message.context?.records ?? []).flatMap((record) =>
        "attachmentId" in record && missingIds.has(record.attachmentId) ? [record.contextId] : [],
      ),
    );
    text = collectComposerContextReferences(text)
      .filter((reference) => missingChips.has(reference.contextId))
      .map((reference) => reference.source)
      .join(" ");
  }
  return {
    text,
    hasText,
    held,
    /** The record of the last restore of this approval into the draft. */
    earlier,
    complete: hasText && !held.includes(undefined),
    /** The record to save with the draft once `placed` has been added to it. */
    restoredBy: (placed: {
      readonly text: string;
      readonly attachmentIds: ReadonlyArray<string>;
    }): RestoredHeldMessage => ({
      approvalId: message.approvalId,
      text: hasText ? earlierText : placed.text,
      attachmentIds: placed.attachmentIds,
    }),
  };
}

export function threadPolicyApprovalDisplay(
  input: {
    readonly approval: ThreadPolicyApproval;
    readonly state: ThreadPolicyApprovalClientState | null;
    readonly local: boolean;
    readonly permitted: boolean;
    readonly failed?: boolean;
  },
  resolve: M = mSource,
) {
  const { state } = input;
  const approval =
    input.approval.status === "pending" &&
    state?.phase === "resolved" &&
    state.result.approval.digest === input.approval.digest
      ? state.result.approval
      : input.approval;
  const pending = approval.status === "pending";
  const busy = state?.phase === "responding" || state?.phase === "checking";
  const uncertain =
    state?.phase === "uncertain" || state?.phase === "checking" || state?.phase === "missing";
  const canAct = pending && input.local && input.permitted && !busy;
  const message = !pending
    ? null
    : !input.local
      ? resolve(msg("Open the original thread to respond."))
      : state?.phase === "missing"
        ? resolve(
            msg("No saved response was found. Retry this response or check its status again."),
          )
        : uncertain
          ? resolve(
              msg("The response may have been saved. Check its status before responding again."),
            )
          : state?.phase === "responding"
            ? resolve(msg("Saving response…"))
            : !input.permitted
              ? resolve(msg("This connection cannot approve or decline this request."))
              : state?.phase === "failed" || input.failed
                ? resolve(msg("The response was not accepted. The request may have changed."))
                : null;
  return {
    approval,
    label: resolve(STATUS_LABELS[approval.status]),
    pending,
    busy,
    uncertain,
    /** An approved message is already in the timeline. */
    showsHeldMessage: approval.status !== "approved",
    endedUnsent: !pending && approval.status !== "approved" && input.local && input.permitted,
    canRespond: canAct && !uncertain,
    canRecover: canAct && uncertain,
    canRetry: canAct && state?.phase === "missing",
    message,
  };
}
