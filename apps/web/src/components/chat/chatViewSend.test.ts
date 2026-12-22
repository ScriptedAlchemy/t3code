import {
  ChatAttachmentId,
  ComposerContextId,
  EnvironmentId,
  ThreadId,
  type ThreadPolicyApprovalMessage,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "../../composerDraftStore";
import { addHeldMessageToDraft } from "./chatViewSend";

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

it("adds a held message once after what was typed, and again once the draft is cleared", () => {
  const draftTarget = {
    environmentId: EnvironmentId.make("held-environment"),
    threadId: ThreadId.make("held-thread"),
  };
  const store = useComposerDraftStore.getState();
  const draft = () => useComposerDraftStore.getState().getComposerDraft(draftTarget);
  // Each restore loads its own files first, so two quick clicks both arrive here with some.
  const restore = () =>
    addHeldMessageToDraft({
      message,
      files: [new File(["notes"], file.name, { type: file.mimeType })],
      draftTarget,
    });

  store.setPrompt(draftTarget, "Typed since");
  const restored = restore();
  expect(restored).toMatch(/^Typed since\n\nRead \[notes\.txt\]\(\S+\) first$/);
  const [copy] = draft()!.files;

  expect(restore()).toBe(restored);
  expect(draft()?.files).toEqual([copy]);

  store.clearComposerContent(draftTarget);
  expect(restore()).toMatch(/^Read \[notes\.txt\]\(\S+\) first$/);
  expect(draft()?.files.map(({ name }) => name)).toEqual(["notes.txt"]);
});
