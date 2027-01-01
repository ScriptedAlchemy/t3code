import {
  heldMessageMissingFromDraft,
  type RestorableHeldMessage,
  type RestoredHeldMessage,
} from "@t3tools/client-runtime/thread-policy-approval";
import {
  reidentifyComposerContext,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";

/**
 * What to add to a draft to put a held message back, or null when the draft still holds all of
 * it. `copies` are its attachments in order; only the ones the draft lacks are used.
 */
export function heldMessageDraftContent<Attachment extends { readonly id: string }>(
  message: Pick<RestorableHeldMessage, "approvalId" | "text" | "context" | "attachments">,
  copies: ReadonlyArray<Attachment>,
  draft: {
    readonly text: string;
    readonly attachments: ReadonlyArray<Attachment>;
    readonly restoredMessages?: ReadonlyArray<RestoredHeldMessage> | undefined;
  },
  createId: () => string,
) {
  const missing = heldMessageMissingFromDraft(message, draft);
  if (missing.complete) return null;
  // This composer lists attachments beside the text, so their chips and records stay behind.
  const records = message.context?.records ?? [];
  const attachmentChips = new Set<string>(
    records.flatMap((record) => ("attachmentId" in record ? [record.contextId] : [])),
  );
  // Fresh ids keep a chip the draft already holds from sharing this message's record.
  const { text, context } = reidentifyComposerContext(
    replaceComposerContextReferences(missing.text, (reference) =>
      attachmentChips.has(reference.contextId) ? "" : reference.source,
    ).trim(),
    records.filter((record) => !attachmentChips.has(record.contextId)),
    createId,
  );
  return {
    text,
    records: text === "" ? [] : context.records,
    attachments: copies.filter((_, index) => missing.held[index] === undefined),
    restored: missing.restoredBy({
      text,
      attachmentIds: copies.map((copy, index) => (missing.held[index] ?? copy).id),
    }),
  };
}
