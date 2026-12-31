import {
  heldMessageMissingFromDraft,
  type RestorableHeldMessage,
} from "@t3tools/client-runtime/thread-policy-approval";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { getMessages, msg } from "gt-react-native";

import {
  importAttachment,
  importAttachmentContents,
  type ImportableAttachment,
} from "../lib/composerContextClipboard";
import {
  removePersistedComposerAttachmentFile,
  type DraftComposerAttachment,
} from "../lib/composerImages";
import { heldMessageDraftContent } from "../lib/heldMessageDraft";
import { scopedThreadKey } from "../lib/scopedEntities";
import { uuidv4 } from "../lib/uuid";
import {
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

const removeCopies = (copies: ReadonlyArray<DraftComposerAttachment>) =>
  Promise.all(
    copies.map((copy) =>
      copy.fileUri ? removePersistedComposerAttachmentFile(copy.fileUri) : undefined,
    ),
  );

/**
 * Appends what a draft lacks of the message an ended approval or a rewind held, with its own file
 * copies. Those come from `contents`, the attachments' saved contents in order, when given, and
 * otherwise from the environment. Resolves once the draft with the message is saved.
 */
export async function restoreHeldMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly message: Pick<RestorableHeldMessage, "approvalId" | "text" | "context" | "attachments">;
  readonly contents?: ReadonlyArray<string>;
}): Promise<void> {
  const { environmentId, message } = input;
  const m = await getMessages();
  await waitForComposerDraftsLoaded();
  const draftKey = scopedThreadKey(environmentId, input.threadId);
  if (heldMessageMissingFromDraft(message, getComposerDraftSnapshot(draftKey)).complete) return;
  const attachments: DraftComposerAttachment[] = [];
  try {
    for (const [index, attachment] of message.attachments.entries()) {
      if (attachment.type !== "image" && attachment.type !== "file")
        throw new Error(m(msg("This message has an attachment that cannot be restored.")));
      const record: ImportableAttachment = {
        kind: attachment.type,
        attachmentId: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
      };
      const saved = input.contents?.[index];
      if (input.contents && saved === undefined)
        throw new Error(m(msg("This message has an attachment that cannot be restored.")));
      attachments.push(
        saved === undefined
          ? await importAttachment(record, environmentId, new AbortController().signal)
          : await importAttachmentContents(record, saved, new AbortController().signal),
      );
    }
    // Read after the files load, so a restore that finished meanwhile counts.
    const draft = getComposerDraftSnapshot(draftKey);
    const content = heldMessageDraftContent(message, attachments, draft, uuidv4);
    if (
      draft.attachments.length + (content?.attachments.length ?? 0) >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    )
      throw new Error(
        m(msg("Make room for this message's attachments in the composer, then try again.")),
      );
    // The merge takes nothing when another restore of this message gets in just before it.
    const taken =
      content !== null &&
      (await mergeComposerDraftContent(draftKey, content)).skippedAttachmentCount === 0
        ? content.attachments
        : [];
    await removeCopies(attachments.filter((copy) => !taken.includes(copy)));
  } catch (error) {
    // A copy the draft took before saving failed is the draft's to keep.
    const kept = new Set(
      getComposerDraftSnapshot(draftKey).attachments.map((attachment) => attachment.id),
    );
    await removeCopies(attachments.filter((copy) => !kept.has(copy.id)));
    throw error;
  }
}
