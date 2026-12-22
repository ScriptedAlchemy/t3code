import type { ThreadPolicyApproval, ThreadPolicyApprovalMessage } from "@t3tools/contracts";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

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

// Letters that would make a match part of a longer word, in scripts that put spaces between words.
const WORD_CHARACTER = /[0-9A-Za-z\u00c0-\u024f\u0370-\u052f]/;

/** Text as a restore can be recognised by: chips by label, except files, whose ids it changes. */
const comparableText = (text: string) =>
  replaceComposerContextReferences(text, ({ kind, label }) =>
    kind === "image" || kind === "file" ? " " : ` ${label} `,
  )
    .replace(/\s+/g, " ")
    .trim();

function containsWords(text: string, words: string): boolean {
  for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + 1)) {
    const joins = (inside: string | undefined, outside: string | undefined) =>
      WORD_CHARACTER.test(inside ?? "") && WORD_CHARACTER.test(outside ?? "");
    const end = at + words.length;
    if (!joins(words[0], text[at - 1]) && !joins(words.at(-1), text[end])) return true;
  }
  return false;
}

/**
 * What putting a held message back would still add to a draft, so a repeated restore adds
 * nothing and one after a partial clear adds only what is gone. It reads the draft's content
 * rather than remembering the restore: drafts outlive the page, and a sent one is empty again.
 */
export function heldMessageMissingFromDraft<
  Attachment extends { readonly name: string; readonly sizeBytes: number },
>(
  message: Pick<ThreadPolicyApprovalMessage, "text" | "context" | "attachments">,
  draft: { readonly text: string; readonly attachments: ReadonlyArray<Attachment> },
) {
  const unclaimed = [...draft.attachments];
  /** The draft's own copy of each message attachment, or undefined where it has none. */
  const held = message.attachments.map((attachment) => {
    const index = unclaimed.findIndex(
      ({ name, sizeBytes }) => name === attachment.name && sizeBytes === attachment.sizeBytes,
    );
    return index === -1 ? undefined : unclaimed.splice(index, 1)[0];
  });
  const messageText = message.text === ATTACHMENT_ONLY_BOOTSTRAP_PROMPT ? "" : message.text;
  const words = comparableText(messageText);
  let text = messageText;
  if (words === "" || containsWords(comparableText(draft.text), words)) {
    // The words are there, so only files that are not still need their chips.
    const missingIds = new Set<string>(
      message.attachments.flatMap(({ id }, index) => (held[index] === undefined ? [id] : [])),
    );
    const missingChips = new Set<string>(
      (message.context?.records ?? []).flatMap((record) =>
        "attachmentId" in record && missingIds.has(record.attachmentId) ? [record.contextId] : [],
      ),
    );
    text = collectComposerContextReferences(messageText)
      .filter((reference) => missingChips.has(reference.contextId))
      .map((reference) => reference.source)
      .join(" ");
  }
  return { text, held, complete: text === "" && !held.includes(undefined) };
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
