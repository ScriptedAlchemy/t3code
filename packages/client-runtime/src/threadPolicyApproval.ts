import type { ThreadPolicyApproval, ThreadPolicyApprovalMessage } from "@t3tools/contracts";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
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
