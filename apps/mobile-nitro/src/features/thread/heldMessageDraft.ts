import {
  heldMessageMissingFromDraft,
  type RestorableHeldMessage,
  type RestoredHeldMessage,
} from "@t3tools/client-runtime/thread-policy-approval";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";

/**
 * What to add to a draft to put a held message back, or null when the draft still holds all of
 * it. `copies` are its attachments in order; only the ones the draft lacks are used.
 */
export function heldMessageDraftContent<Attachment extends { readonly id: string }>(
  message: RestorableHeldMessage,
  copies: ReadonlyArray<Attachment>,
  draft: {
    readonly text: string;
    readonly attachments: ReadonlyArray<Attachment>;
    readonly restoredMessages?: ReadonlyArray<RestoredHeldMessage> | undefined;
  },
) {
  const missing = heldMessageMissingFromDraft(message, draft);
  if (missing.complete) return null;
  // This composer lists attachments beside the text, so their chips and records stay behind.
  const records = message.context?.records ?? [];
  const attachmentChips = new Set<string>(
    records.flatMap((record) => ("attachmentId" in record ? [record.contextId] : [])),
  );
  const text = replaceComposerContextReferences(missing.text, (reference) =>
    attachmentChips.has(reference.contextId) ? "" : reference.source,
  ).trim();
  return {
    text,
    records: text === "" ? [] : records.filter((record) => !attachmentChips.has(record.contextId)),
    attachments: copies.filter((_, index) => missing.held[index] === undefined),
    restored: missing.restoredBy({
      text,
      attachmentIds: copies.map((copy, index) => (missing.held[index] ?? copy).id),
    }),
  };
}
