import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ScopedThreadRef,
  type ThreadPolicyApprovalMessage,
} from "@t3tools/contracts";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import {
  copySentAttachments,
  discardAttachmentFiles,
  readDraftAttachments,
  restoreDraftAttachments,
  trackDraftImport,
} from "../../state/composerAttachments.ts";
import {
  readComposerDraft,
  restoreComposerDraft,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import { queueComposerDraft } from "./Composer.tsx";

/** Puts the message an ended approval held back in its thread's draft, with its own file copies. */
export async function restoreHeldMessage(
  ref: ScopedThreadRef,
  message: ThreadPolicyApprovalMessage,
): Promise<void> {
  const key = `${ref.environmentId}:${ref.threadId}`;
  await waitForComposerDraftsLoaded();
  await trackDraftImport(key, async () => {
    const attachments = await copySentAttachments(ref.environmentId, message.attachments);
    if (
      readDraftAttachments(key).length + attachments.length >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      discardAttachmentFiles(attachments);
      throw new Error(
        m(msg("Make room for this message's attachments in the composer, then try again.")),
      );
    }
    // This composer lists attachments beside the text, so their chips and records stay behind.
    const records = message.context?.records ?? [];
    const attachmentChips = new Set<string>(
      records.flatMap((record) => ("attachmentId" in record ? [record.contextId] : [])),
    );
    const text =
      message.text === ATTACHMENT_ONLY_BOOTSTRAP_PROMPT
        ? ""
        : replaceComposerContextReferences(message.text, (reference) =>
            attachmentChips.has(reference.contextId) ? "" : reference.source,
          ).trim();
    restoreDraftAttachments(key, ref.environmentId, attachments);
    restoreComposerDraft(
      key,
      text,
      records.filter((record) => !attachmentChips.has(record.contextId)),
    );
    queueComposerDraft(ref, readComposerDraft(key).text, "append");
  });
}
