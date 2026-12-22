import type { RestorableHeldMessage } from "@t3tools/client-runtime/thread-policy-approval";
import {
  ChatAttachmentId,
  ComposerContextId,
  type ComposerContextRecord,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";

import { heldMessageDraftContent } from "./heldMessageDraft.ts";

const file = { name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 };
const fileRecord = (id: string) => ({
  ...file,
  version: 1 as const,
  kind: "file" as const,
  contextId: ComposerContextId.make(`chip-${id}`),
  label: file.name,
  attachmentId: id,
});
const commentRecord = (id: string, text: string) => ({
  version: 1 as const,
  kind: "review-comment" as const,
  contextId: ComposerContextId.make(`review-comment_${id}`),
  label: "App.tsx L10",
  sectionId: "section",
  sectionTitle: "App.tsx",
  filePath: "src/App.tsx",
  startIndex: 0,
  endIndex: 1,
  rangeLabel: "L10",
  text,
  diff: "+a",
});
const held = (
  approvalId: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord> = [],
  attachmentIds: ReadonlyArray<string> = [],
): RestorableHeldMessage => ({
  approvalId,
  createdBy: "user",
  text,
  context: { version: 1, records },
  attachments: attachmentIds.map((id) => ({
    ...file,
    type: "file",
    id: ChatAttachmentId.make(id),
  })),
});
const withFile = (approvalId: string, id: string) =>
  held(
    approvalId,
    `Read ${formatComposerContextReference(fileRecord(id))} first`,
    [fileRecord(id)],
    [id],
  );
type Copy = typeof file & { readonly id: string };
type Draft = Parameters<typeof heldMessageDraftContent<Copy>>[2];
let copies = 0;
/** What a restore adds, or null, and the draft it leaves. */
const restore = (draft: Draft, message: RestorableHeldMessage) => {
  copies += 1;
  const id = `copy-${copies}`;
  const added = heldMessageDraftContent<Copy>(
    message,
    message.attachments.map(() => ({ ...file, id })),
    draft,
  );
  const next: Draft =
    added === null
      ? draft
      : {
          text: [added.text, draft.text].filter((part) => part !== "").join("\n\n"),
          attachments: [...added.attachments, ...draft.attachments],
          restoredMessages: [...(draft.restoredMessages ?? []), added.restored],
        };
  return { added, draft: next };
};

it("adds nothing to a draft that still holds the message, and only what is gone otherwise", () => {
  const message = withFile("a", "held-notes");
  const once = restore({ text: "Typed since", attachments: [] }, message);
  expect(once.added).toMatchObject({ text: "Read  first", records: [] });
  expect(once.added?.attachments).toHaveLength(1);
  expect(restore(once.draft, message).added).toBeNull();
  expect(restore({ ...once.draft, text: "" }, message).added).toMatchObject({
    text: "Read  first",
    attachments: [],
  });
  expect(restore({ ...once.draft, attachments: [] }, message).added).toMatchObject({
    text: "",
    attachments: [{ name: "notes.txt" }],
  });
});

it("puts back every message that only looks like what the draft holds", () => {
  for (const [text, typed] of [
    ["yes", "yes, but wait until Friday"],
    ["1", "use version 1.5"],
    ["delete the branch", "Do not delete the branch"],
    ["continue", "continue"],
  ] as const)
    expect(restore({ text: typed, attachments: [] }, held("a", text)).added?.text).toBe(text);

  const first = restore({ text: "", attachments: [] }, withFile("a", "first"));
  expect(restore(first.draft, withFile("b", "second")).added).toMatchObject({
    text: "Read  first",
    attachments: [{ name: "notes.txt" }],
  });

  const comment = (id: string, text: string) => {
    const record = commentRecord(id, text);
    return held(id, formatComposerContextReference(record), [record]);
  };
  const renamed = restore({ text: "", attachments: [] }, comment("a", "Rename this"));
  expect(restore(renamed.draft, comment("b", "Delete this instead")).added?.records).toMatchObject([
    { text: "Delete this instead" },
  ]);
});
