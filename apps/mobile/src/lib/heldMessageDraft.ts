import {
  heldMessageMissingFromDraft,
  type RestorableHeldMessage,
  type RestoredHeldMessage,
} from "@t3tools/client-runtime/thread-policy-approval";
import {
  reidentifyComposerContext,
  remapComposerContextAttachments,
} from "@t3tools/shared/composerContextReferences";

import type { DraftComposerAttachment } from "./composerImages";

/**
 * What to merge into a draft to put a held message back, or null when the draft still holds all
 * of it. `copies` are its attachments in order; only the ones the draft lacks are used.
 */
export function heldMessageDraftContent(
  message: Pick<RestorableHeldMessage, "approvalId" | "text" | "context" | "attachments">,
  copies: ReadonlyArray<DraftComposerAttachment>,
  draft: {
    readonly text: string;
    readonly attachments: ReadonlyArray<DraftComposerAttachment>;
    readonly restoredMessages?: ReadonlyArray<RestoredHeldMessage> | undefined;
  },
  createId: () => string,
) {
  const missing = heldMessageMissingFromDraft(message, draft);
  if (missing.complete) return null;
  const placed = copies.map((copy, index) => missing.held[index] ?? copy);
  // Fresh ids keep a chip the draft already holds from sharing this message's record.
  const { text, context } = reidentifyComposerContext(
    missing.text,
    remapComposerContextAttachments(message.context, message.attachments, placed)?.records ?? [],
    createId,
  );
  return {
    text,
    context,
    attachments: copies.filter((_, index) => missing.held[index] === undefined),
    restored: {
      message: missing.restoredBy({ text, attachmentIds: placed.map(({ id }) => id) }),
      earlier: missing.earlier,
    },
  };
}
