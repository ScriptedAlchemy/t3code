import {
  ChatAttachmentId,
  ComposerContextId,
  type ThreadPolicyApprovalMessage,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";

import { heldMessageDraftContent } from "./heldMessageDraft";

const file = { name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 };
const record = {
  ...file,
  version: 1 as const,
  kind: "file" as const,
  contextId: ComposerContextId.make("held-file"),
  label: "notes.txt",
  attachmentId: "held-notes",
};
const message: ThreadPolicyApprovalMessage = {
  createdBy: "user",
  text: `Read ${formatComposerContextReference(record)} first`,
  context: { version: 1, records: [record] },
  attachments: [{ ...file, type: "file", id: ChatAttachmentId.make("held-notes") }],
};

it("adds nothing to a draft that still holds the message, and only what is gone otherwise", () => {
  const copy = (id: string) => ({
    ...file,
    id,
    type: "file" as const,
    fileUri: `file:///${id}.txt`,
  });
  const content = (id: string, draft: Parameters<typeof heldMessageDraftContent>[2]) =>
    heldMessageDraftContent(message, [copy(id)], draft, () => `chip-${id}`);

  const first = content("first", { text: "Typed since", attachments: [] })!;
  expect(first).toMatchObject({
    text: "Read [notes.txt](t3-context://v1/file/chip-first) first",
    context: { records: [{ contextId: "chip-first", attachmentId: "first" }] },
    attachments: [copy("first")],
  });
  const restored = { text: `Typed since\n\n${first.text}`, attachments: first.attachments };
  expect(content("second", restored)).toBeNull();
  // Clearing the text leaves the file in the strip, so the new chip names that copy.
  expect(content("second", { ...restored, text: "" })).toMatchObject({
    context: { records: [{ contextId: "chip-second", attachmentId: "first" }] },
    attachments: [],
  });
});
