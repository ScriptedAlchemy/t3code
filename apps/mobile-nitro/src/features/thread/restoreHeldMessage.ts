import {
  heldMessageMissingFromDraft,
  type RestorableHeldMessage,
} from "@t3tools/client-runtime/thread-policy-approval";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import {
  copySentAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
  trackDraftImport,
} from "../../state/composerAttachments.ts";
import { discardAttachmentFiles } from "../../state/attachmentCache.ts";
import {
  addHeldMessageToComposerDraft,
  readComposerDraft,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import { queueComposerDraft } from "./Composer.tsx";
import { heldMessageDraftContent } from "./heldMessageDraft.ts";

/**
 * Puts the message an ended approval or a rewind held back in its thread's draft, unless it is still
 * there. Its files come from `contents`, their saved contents in order, when given.
 */
export async function restoreHeldMessage(
  ref: ScopedThreadRef,
  message: Pick<RestorableHeldMessage, "approvalId" | "text" | "context" | "attachments">,
  contents?: ReadonlyArray<string>,
): Promise<void> {
  const key = `${ref.environmentId}:${ref.threadId}`;
  await waitForComposerDraftsLoaded();
  const readDraft = () => ({ ...readComposerDraft(key), attachments: readDraftAttachments(key) });
  if (heldMessageMissingFromDraft(message, readDraft()).complete) return;
  await trackDraftImport(key, async () => {
    const copies = await copySentAttachments(ref.environmentId, message.attachments, contents);
    // Read after the files load, and added without a pause, so a second restore sees the first.
    const draft = readDraft();
    const content = heldMessageDraftContent(message, copies, draft, randomUUID);
    const attachments = content?.attachments ?? [];
    if (draft.attachments.length + attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      discardAttachmentFiles(copies);
      throw new Error(
        m(msg("Make room for this message's attachments in the composer, then try again.")),
      );
    }
    discardAttachmentFiles(copies.filter((copy) => !attachments.includes(copy)));
    if (content === null) return;
    restoreDraftAttachments(key, ref.environmentId, attachments);
    addHeldMessageToComposerDraft(key, content.text, content.records, content.restored);
    queueComposerDraft(ref, readComposerDraft(key).text, "append");
  });
}
