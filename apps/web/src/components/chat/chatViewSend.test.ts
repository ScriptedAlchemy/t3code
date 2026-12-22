import type { RestorableHeldMessage } from "@t3tools/client-runtime/thread-policy-approval";
import {
  ChatAttachmentId,
  ComposerContextId,
  type ComposerContextRecord,
  EnvironmentId,
  MessageId,
  ProjectFactId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { partializeComposerDraftStoreState, useComposerDraftStore } from "../../composerDraftStore";
import { addHeldMessageToDraft, heldMessagePartsLeftOut, restoreHeldMessage } from "./chatViewSend";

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

const saved = () => JSON.stringify(partializeComposerDraftStoreState(store()));
const reload = () => {
  const { merge } = useComposerDraftStore.persist.getOptions();
  const state = JSON.parse(saved());
  store().clearComposerContent(draftTarget);
  useComposerDraftStore.setState(merge!(state, store()));
};

beforeEach(() => useComposerDraftStore.setState({ draftsByThreadKey: {} }));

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
  reload();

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

it("gives a restored file its contents back when a reload lost them, in the row it had", async () => {
  const message = withFile("a", "held-notes");
  const restored = restore(message);
  reload();
  expect(draft()?.files.map((entry) => entry.file)).toEqual([null]);

  expect(restore(message)).toBe(restored);
  expect(await Promise.all(draft()!.files.map((entry) => entry.file?.text()))).toEqual(["notes"]);
});

it("loads a file again when only its empty row survived a reload", async () => {
  const message = withFile("a", "held-notes");
  const restoreFromCard = () =>
    restoreHeldMessage({
      message,
      environmentId: draftTarget.environmentId,
      draftTarget,
      composerHasPendingAttachments: false,
      createAssetUrl: undefined as never,
    });
  restore(message);
  expect((await restoreFromCard()).error).toBeNull();
  reload();
  // Nothing is connected here, so asking for the file is what fails.
  expect((await restoreFromCard()).error).toBe("The environment is not connected.");
});

it("recognises restored text after an edit is undone", () => {
  const message = held("a", "Rotate the key");
  restore(message);
  for (const edited of ["Rotate the key!", "Rotate the", ""]) {
    store().setPrompt(draftTarget, edited);
    store().setPrompt(draftTarget, "Rotate the key");
    expect(restore(message)).toBe("Rotate the key");
  }
  // An emptied draft is still not saved.
  store().setPrompt(draftTarget, "");
  expect(saved()).not.toContain("Rotate the key");
  store().clearComposerContent(draftTarget);
  expect(draft()).toBeNull();
});

it("does not save restored words the user deleted, and puts them back when asked", () => {
  // A chosen setting keeps the draft itself alive once its text is gone.
  store().setRuntimeMode(draftTarget, "full-access");
  restore(held("a", "Rotate the key"));
  expect(saved()).toContain("Rotate the key");
  store().setPrompt(draftTarget, "Never mind");
  expect(saved()).not.toContain("Rotate the key");
  expect(restore(held("a", "Rotate the key"))).toBe("Never mind\n\nRotate the key");
});

describe("what a held message carries besides text and files", () => {
  const knowledgeRecord = (factId: string): ComposerContextRecord => ({
    version: 1,
    kind: "project-knowledge",
    contextId: ComposerContextId.make("project-knowledge"),
    label: `Knowledge ${factId}`,
    knowledge: {
      environmentId: EnvironmentId.make("held-environment"),
      projectId: ProjectId.make("held-project"),
      selections: [{ kind: "fact", factId: ProjectFactId.make(factId), revision: 1 }],
      maxBytes: 1000,
    },
  });
  const annotation = {
    version: 1 as const,
    kind: "preview-annotation" as const,
    contextId: ComposerContextId.make("preview-annotation_button"),
    label: "Button",
    annotationId: "button",
    pageUrl: "http://localhost/",
    pageTitle: "Home",
    comment: "Make this blue",
    targetSummary: "Button",
    styleChanges: [],
    screenshotContextId: ComposerContextId.make("image_button"),
  };
  const screenshot = {
    version: 1 as const,
    kind: "image" as const,
    contextId: ComposerContextId.make("image_button"),
    label: "button.png",
    attachmentId: "held-screenshot",
    name: "button.png",
    mimeType: "image/png",
    sizeBytes: 5,
  };
  const reply = (id: string) => ({
    version: 1 as const,
    kind: "response" as const,
    contextId: ComposerContextId.make(`response_${id}`),
    label: `Reply ${id}`,
    itemId: TurnItemId.make(`item-${id}`),
    citation: {
      version: 1 as const,
      ...draftTarget,
      messageId: MessageId.make(id),
      text: "Earlier answer",
      start: 0,
      end: 14,
      prefix: "",
      suffix: "",
    },
  });

  it("puts back a message that is only a page annotation, with its screenshot", () => {
    const message: RestorableHeldMessage = {
      ...held("a", chip(annotation), [annotation, screenshot]),
      attachments: [
        {
          type: "image",
          id: ChatAttachmentId.make("held-screenshot"),
          name: "button.png",
          mimeType: "image/png",
          sizeBytes: 5,
        },
      ],
    };
    const restored = restore(message);
    expect(draft()?.previewAnnotations).toMatchObject([{ comment: "Make this blue" }]);
    // The shared id is what makes the image this annotation's screenshot.
    expect(draft()?.images.map(({ id }) => id)).toEqual([draft()?.previewAnnotations[0]?.id]);
    expect(restored).toContain("t3-context://v1/preview-annotation/");
    expect(heldMessagePartsLeftOut(message, draftTarget)).toEqual([]);

    expect(restore(message)).toBe(restored);
    expect(draft()?.previewAnnotations).toHaveLength(1);
    expect(draft()?.images).toHaveLength(1);

    restore({ ...message, approvalId: "b" });
    expect(draft()?.previewAnnotations).toHaveLength(2);
    expect(draft()?.images).toHaveLength(2);
  });

  it("puts back the reply and project knowledge", () => {
    const message = held("a", `${chip(reply("one"))} Use ${chip(knowledgeRecord("one"))} here`, [
      reply("one"),
      knowledgeRecord("one"),
    ]);
    expect(restore(message)).toBe(`Use ${chip(knowledgeRecord("one"))} here`);
    expect(draft()?.replyTo).toEqual(reply("one"));
    expect(draft()?.knowledgeContexts).toEqual([knowledgeRecord("one")]);
    expect(heldMessagePartsLeftOut(message, draftTarget)).toEqual([]);

    // A dismissed reply is a missing part like any other.
    store().setReplyTo(draftTarget, null);
    expect(restore(message)).toBe(`Use ${chip(knowledgeRecord("one"))} here`);
    expect(draft()?.replyTo).toEqual(reply("one"));
  });

  it("says what the draft could not take, and leaves what it holds alone", async () => {
    store().setReplyTo(draftTarget, reply("mine"));
    store().setKnowledgeContext(draftTarget, knowledgeRecord("mine") as never);
    const plugin = {
      version: 1 as const,
      kind: "example-ticket" as const,
      contextId: ComposerContextId.make("ticket"),
      label: "Ticket 7",
      payload: { id: 7 },
    };
    const message = held(
      "a",
      `${chip(reply("held"))} Use ${chip(knowledgeRecord("held"))} for ${chip(plugin)} now`,
      [reply("held"), knowledgeRecord("held"), plugin],
    );
    restore(message);
    expect(draft()?.replyTo).toEqual(reply("mine"));
    expect(draft()?.knowledgeContexts).toEqual([knowledgeRecord("mine")]);
    expect(draft()?.prompt).toBe(`${chip(knowledgeRecord("mine"))} \n\nUse for now`);

    // Every part that fits is in the draft, so this restore only has the rest to report.
    const { error, notice } = (await restoreHeldMessage({
      message,
      environmentId: draftTarget.environmentId,
      draftTarget,
      composerHasPendingAttachments: false,
      createAssetUrl: undefined as never,
    })) as { error: string | null; notice?: string | null };
    expect(error).toBeNull();
    for (const label of ["Reply held", "Knowledge held", "Ticket 7"])
      expect(notice).toContain(label);
  });
});
