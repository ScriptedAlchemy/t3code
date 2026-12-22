import type { RestorableHeldMessage } from "@t3tools/client-runtime/thread-policy-approval";
import {
  ChatAttachmentId,
  ComposerContextId,
  type ComposerContextRecord,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { partializeComposerDraftStoreState, useComposerDraftStore } from "../../composerDraftStore";
import { addHeldMessageToDraft } from "./chatViewSend";

const draftTarget = {
  environmentId: EnvironmentId.make("held-environment"),
  threadId: ThreadId.make("held-thread"),
};
const store = () => useComposerDraftStore.getState();
const draft = () => store().getComposerDraft(draftTarget);
const chip = formatComposerContextReference;

const file = { name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 };
const fileRecord = (id: string) => ({
  ...file,
  version: 1 as const,
  kind: "file" as const,
  contextId: ComposerContextId.make(`chip-${id}`),
  label: file.name,
  attachmentId: id,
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
  held(approvalId, `Read ${chip(fileRecord(id))} first`, [fileRecord(id)], [id]);
// Each restore loads its own files first, so two quick clicks both arrive here with some.
const restore = (message: RestorableHeldMessage, body = "notes") =>
  addHeldMessageToDraft({
    message,
    files: message.attachments.map(({ name }) => new File([body], name, { type: file.mimeType })),
    draftTarget,
  });

beforeEach(() => store().clearComposerContent(draftTarget));

it("adds a held message once after what was typed, and again once the draft is cleared", () => {
  const message = withFile("a", "held-notes");
  store().setPrompt(draftTarget, "Typed since");
  const restored = restore(message);
  expect(restored).toMatch(/^Typed since\n\nRead \[notes\.txt\]\(\S+\) first$/);
  const [copy] = draft()!.files;

  expect(restore(message)).toBe(restored);
  store().setPrompt(draftTarget, `${restored}\n\nTyped after`);
  expect(restore(message)).toBe(`${restored}\n\nTyped after`);
  expect(draft()?.files).toEqual([copy]);

  store().clearComposerContent(draftTarget);
  expect(restore(message)).toMatch(/^Read \[notes\.txt\]\(\S+\) first$/);
  expect(draft()?.files.map(({ name }) => name)).toEqual(["notes.txt"]);
});

it("still recognises a repeated restore after a reload", () => {
  const message = withFile("a", "held-notes");
  const restored = restore(message);
  const [copy] = draft()!.files;
  const { merge } = useComposerDraftStore.persist.getOptions();
  const saved = JSON.parse(JSON.stringify(partializeComposerDraftStoreState(store())));
  store().clearComposerContent(draftTarget);
  useComposerDraftStore.setState(merge!(saved, store()));

  expect(restore(message)).toBe(restored);
  expect(draft()?.files.map(({ id }) => id)).toEqual([copy!.id]);
});

describe("held messages that only look alike all come back", () => {
  it.each([
    ["yes", "yes, but wait until Friday"],
    ["1", "use version 1.5"],
    ["delete the branch", "Do not delete the branch"],
  ])("%s beside %s", (text, typed) => {
    store().setPrompt(draftTarget, typed);
    expect(restore(held("a", text))).toBe(`${typed}\n\n${text}`);
  });

  it("files of one name and size, under the same words", async () => {
    restore(withFile("a", "first"), "11111");
    restore(withFile("b", "second"), "22222");
    expect(await Promise.all(draft()!.files.map((entry) => entry.file!.text()))).toEqual([
      "11111",
      "22222",
    ]);
    expect(draft()!.prompt.split("Read").length - 1).toBe(2);
  });

  it("review comments on the same lines", () => {
    const comment = (id: string, text: string) => ({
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
    for (const [id, text] of [
      ["a", "Rename this"],
      ["b", "Delete this instead"],
    ] as const)
      restore(held(id, chip(comment(id, text)), [comment(id, text)]));
    expect(draft()!.reviewComments.map(({ text }) => text)).toEqual([
      "Rename this",
      "Delete this instead",
    ]);
  });

  it("terminal excerpts of the same lines", () => {
    const excerpt = (id: string, text: string) => ({
      version: 1 as const,
      kind: "terminal" as const,
      contextId: ComposerContextId.make(`terminal_${id}`),
      label: "Terminal 1 lines 1-2",
      terminalId: "t1",
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 2,
      text,
    });
    for (const [id, text] of [
      ["a", "error one"],
      ["b", "error two"],
    ] as const)
      restore(held(id, `Fix ${chip(excerpt(id, text))}`, [excerpt(id, text)]));
    expect(draft()!.terminalContexts.map(({ text }) => text)).toEqual(["error one", "error two"]);
  });
});

it("restores a held request to implement a plan", () => {
  const text = "PLEASE IMPLEMENT THIS PLAN:\n\nStep one";
  expect(restore(held("a", text))).toBe(text);
  expect(restore(held("a", text))).toBe(text);
});
