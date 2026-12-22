import {
  ChatAttachmentId,
  ComposerContextId,
  type ThreadPolicyApprovalMessage,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";

import { heldMessageDraftContent } from "./heldMessageDraft.ts";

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
  const content = (
    id: string,
    draft: { text: string; attachments: ReadonlyArray<typeof file & { id: string }> },
  ) => heldMessageDraftContent(message, [{ ...file, id }], draft);

  const first = content("first", { text: "Typed since", attachments: [] })!;
  expect(first).toEqual({
    text: "Read  first",
    records: [],
    attachments: [{ ...file, id: "first" }],
  });
  const restored = { text: `${first.text}\n\nTyped since`, attachments: first.attachments };
  expect(content("second", restored)).toBeNull();
  expect(content("second", { ...restored, text: "" })).toEqual({ ...first, attachments: [] });
});
