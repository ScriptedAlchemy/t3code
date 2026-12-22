import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type EnvironmentId,
  type ThreadId,
  type ThreadPolicyApprovalMessage,
} from "@t3tools/contracts";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  remapComposerContextAttachments,
} from "@t3tools/shared/composerContextReferences";
import { getMessages, msg } from "gt-react-native";

import { reidentifyComposerContext } from "../lib/composerContext";
import { importAttachment } from "../lib/composerContextClipboard";
import {
  removePersistedComposerAttachmentFile,
  type DraftComposerAttachment,
} from "../lib/composerImages";
import { scopedThreadKey } from "../lib/scopedEntities";
import { uuidv4 } from "../lib/uuid";
import {
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

/** Appends the message an ended approval held to its thread's draft, with its own file copies. */
export async function restoreHeldMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly message: ThreadPolicyApprovalMessage;
}): Promise<void> {
  const { environmentId, message } = input;
  const m = await getMessages();
  await waitForComposerDraftsLoaded();
  const draftKey = scopedThreadKey(environmentId, input.threadId);
  const attachments: DraftComposerAttachment[] = [];
  try {
    for (const attachment of message.attachments) {
      if (attachment.type !== "image" && attachment.type !== "file")
        throw new Error(m(msg("This message has an attachment that cannot be restored.")));
      attachments.push(
        await importAttachment(
          {
            kind: attachment.type,
            attachmentId: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
          },
          environmentId,
          new AbortController().signal,
        ),
      );
    }
    if (
      getComposerDraftSnapshot(draftKey).attachments.length + attachments.length >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    )
      throw new Error(
        m(msg("Make room for this message's attachments in the composer, then try again.")),
      );
  } catch (error) {
    await Promise.all(
      attachments.map((attachment) =>
        attachment.fileUri ? removePersistedComposerAttachmentFile(attachment.fileUri) : undefined,
      ),
    );
    throw error;
  }
  // Fresh ids keep a chip the draft already holds from sharing this message's record.
  const { text, context } = reidentifyComposerContext(
    message.text === ATTACHMENT_ONLY_BOOTSTRAP_PROMPT ? "" : message.text,
    remapComposerContextAttachments(message.context, message.attachments, attachments)?.records ??
      [],
    uuidv4,
  );
  await mergeComposerDraftContent(draftKey, { text, context, attachments });
}
