import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, rs } from "@rstest/core";

import { heldMessageDraftContent } from "../features/thread/heldMessageDraft.ts";

const saved = rs.hoisted(() => ({ document: "" }));
rs.mock("../platform/native.ts", () => ({
  t3Platform: () => ({
    readCacheFile: async () =>
      JSON.stringify({
        version: 1,
        drafts: {
          "env:idle~queued-edit~run-1": {
            text: "Unsaved edit [notes.txt](t3-context://v1/file/att-1)",
          },
          "env:typing": {
            text: "Unsent draft",
            restoredMessages: [{ approvalId: "saved", text: "Unsent draft", attachmentIds: [] }],
          },
          "env:typing~queued-edit~run-2": { text: "Other unsaved edit" },
        },
      }),
    writeCacheFile: async (_path: string, text: string) => {
      saved.document = text;
    },
  }),
}));
rs.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const {
  addComposerDraftRecord,
  addHeldMessageToComposerDraft,
  clearComposerDraft,
  composerDraftContext,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} = await import("./composerDrafts.ts");

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

it("sends the renamed thread's record for a chip written before the rename", () => {
  const before = threadContextRecord(ref, "Old title");
  addComposerDraftRecord("renamed", before);
  const text = `see ${formatComposerContextReference(before)}`;

  const after = threadContextRecord(ref, "New title");
  addComposerDraftRecord("renamed", after);

  expect(composerDraftContext("renamed", text)).toEqual([after]);
});

it("does not send a record whose chip sits inside a fenced code block", () => {
  const record = threadContextRecord(ref, "Title");
  addComposerDraftRecord("fenced", record);
  const text = `\`\`\`\n${formatComposerContextReference(record)}\n\`\`\``;

  expect(composerDraftContext("fenced", text)).toEqual([]);
});

it("keeps the follow-up typed while a failed send was pending", () => {
  setComposerDraftText("pending", "Check the build");
  clearComposerDraft("pending");
  setComposerDraftText("pending", "Also check the logs");

  restoreComposerDraft("pending", "Check the build", []);

  expect(readComposerDraft("pending").text).toBe("Check the build\n\nAlso check the logs");
});

it("returns an edit left open at quit to its thread's composer only when that is empty", async () => {
  await waitForComposerDraftsLoaded();

  // The queued message keeps its attachment, so its chip stays behind.
  expect(readComposerDraft("env:idle").text).toBe("Unsaved edit ");
  expect(readComposerDraft("env:idle~queued-edit~run-1").text).toBe("");
  expect(readComposerDraft("env:typing").text).toBe("Unsent draft");
  expect(readComposerDraft("env:typing").restoredMessages).toMatchObject([{ approvalId: "saved" }]);
  expect(readComposerDraft("env:typing~queued-edit~run-2").text).toBe("");
});

it("puts a held message ahead of the same words, and remembers it until the draft is cleared", () => {
  const restored = { approvalId: "approval", text: "continue", attachmentIds: [] };
  setComposerDraftText("held", "continue");
  addHeldMessageToComposerDraft("held", "continue", [], restored);
  expect(readComposerDraft("held")).toEqual({
    text: "continue\n\ncontinue",
    records: [],
    restoredMessages: [restored],
  });

  setComposerDraftText("held", "continue\n\nTyped after");
  expect(readComposerDraft("held").restoredMessages).toEqual([restored]);
  clearComposerDraft("held");
  expect(readComposerDraft("held").restoredMessages).toBeUndefined();
});

it("recognises a held message after an edit is undone, and never saves its deleted words", async () => {
  const message = {
    approvalId: "key",
    createdBy: "user" as const,
    text: "Rotate the key",
    attachments: [],
  };
  const missing = () =>
    heldMessageDraftContent(
      message,
      [],
      { ...readComposerDraft("undo"), attachments: [] },
      () => "id",
    );
  const added = missing()!;
  addHeldMessageToComposerDraft("undo", added.text, added.records, added.restored);
  for (const edited of ["Rotate the key!", "Rotate the", ""]) {
    setComposerDraftText("undo", edited);
    setComposerDraftText("undo", "Rotate the key");
    expect(missing()).toBeNull();
  }

  await rs.waitFor(() => expect(saved.document).toContain("Rotate the key"));
  setComposerDraftText("undo", "Never mind");
  await rs.waitFor(() => expect(saved.document).toContain("Never mind"));
  expect(saved.document).not.toContain("Rotate the key");
});
