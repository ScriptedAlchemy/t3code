import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "@rstest/core";

import type { DraftComposerAttachment } from "../lib/composerImages";
import {
  hasInlineSideMarker,
  sameSideQuestionContent,
  splitSideQuestionDraft,
} from "./side-question";
import type { ComposerDraft, SentSideMessage } from "./use-composer-drafts";

function fileAttachment(id: string): DraftComposerAttachment {
  return {
    type: "file",
    id,
    name: `${id}.log`,
    mimeType: "text/plain",
    sizeBytes: 3,
    fileUri: `file:///documents/${id}`,
  } as DraftComposerAttachment;
}

function fileRecord(id: string): ComposerContextRecord {
  return {
    version: 1,
    kind: "file",
    contextId: ComposerContextId.make(id),
    label: `${id}.log`,
    attachmentId: id,
    name: `${id}.log`,
    mimeType: "text/plain",
    sizeBytes: 3,
  } as ComposerContextRecord;
}

function chip(record: ComposerContextRecord): string {
  return formatComposerContextReference(record);
}

function draft(
  text: string,
  attachments: ReadonlyArray<DraftComposerAttachment>,
  records: ReadonlyArray<ComposerContextRecord> = [],
): ComposerDraft {
  return {
    text,
    attachments,
    ...(records.length > 0 ? { context: { version: 1, records } } : {}),
  };
}

function saved(
  attachments: ReadonlyArray<DraftComposerAttachment>,
  records: ReadonlyArray<ComposerContextRecord> = [],
): SentSideMessage {
  return {
    targetThreadId: "side",
    forkCommandId: "fork",
    commandId: "command",
    messageId: "message",
    status: "shown",
    draft: draft("/side q", attachments, records),
  } as unknown as SentSideMessage;
}

describe("splitSideQuestionDraft", () => {
  it("puts each referenced file in the part whose text contains its chip", () => {
    const note = fileRecord("note-file");
    const question = fileRecord("question-file");
    const parts = splitSideQuestionDraft(
      draft(
        `note ${chip(note)}\n\n/side q ${chip(question)}`,
        [fileAttachment("note-file"), fileAttachment("question-file")],
        [note, question],
      ),
    )!;
    expect(parts.note.attachments.map(({ id }) => id)).toEqual(["note-file"]);
    expect(parts.question.attachments.map(({ id }) => id)).toEqual(["question-file"]);
    expect(parts.note.context?.records.map(({ contextId }) => contextId)).toEqual(["note-file"]);
    expect(parts.question.context?.records.map(({ contextId }) => contextId)).toEqual([
      "question-file",
    ]);
  });

  it("keeps a preview screenshot with its annotation when the question moves between drafts", () => {
    const image: ComposerContextRecord = {
      version: 1,
      kind: "image",
      contextId: ComposerContextId.make("screen"),
      label: "Screenshot",
      attachmentId: "local-image",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 123,
    };
    const annotation: ComposerContextRecord = {
      version: 1,
      kind: "preview-annotation",
      contextId: ComposerContextId.make("preview"),
      label: "Button",
      annotationId: "button",
      pageUrl: "https://example.com",
      pageTitle: null,
      comment: "Check the button",
      targetSummary: "Button",
      styleChanges: [],
      screenshotContextId: image.contextId,
    };
    const attachments = [{ id: image.attachmentId }];
    const context = { version: 1 as const, records: [annotation, image] };
    const parts = splitSideQuestionDraft({
      text: `note\n\n/side q ${chip(annotation)}`,
      context,
      attachments,
    })!;
    expect(parts.question.attachments).toEqual(attachments);
    expect(parts.note.attachments).toEqual([]);
    const moved = splitSideQuestionDraft(
      { text: `note ${chip(annotation)}\n\n/side q`, context, attachments },
      { draft: parts.question },
    )!;
    expect(moved.note.attachments).toEqual(attachments);
    expect(moved.question.attachments).toEqual([]);
  });

  it("keeps each unreferenced file on the saved side, the question without a note, or the note", () => {
    const savedFile = fileAttachment("saved");
    const newFile = fileAttachment("new");
    const withNote = splitSideQuestionDraft(
      draft("note\n\n/side q", [savedFile, newFile]),
      saved([savedFile]),
    )!;
    expect(withNote.question.attachments.map(({ id }) => id)).toEqual(["saved"]);
    expect(withNote.note.attachments.map(({ id }) => id)).toEqual(["new"]);

    const withoutNote = splitSideQuestionDraft(draft("/side q", [newFile]))!;
    expect(withoutNote.question.attachments.map(({ id }) => id)).toEqual(["new"]);
    expect(withoutNote.note.attachments).toEqual([]);
  });

  it("moves a saved file to the note once its chip is there", () => {
    const record = fileRecord("moved");
    const parts = splitSideQuestionDraft(
      draft(`note ${chip(record)}\n\n/side q`, [fileAttachment("moved")], [record]),
      saved([fileAttachment("moved")]),
    )!;
    expect(parts.note.attachments.map(({ id }) => id)).toEqual(["moved"]);
    expect(parts.question.attachments).toEqual([]);
    expect(parts.note.context?.records.map(({ contextId }) => contextId)).toEqual(["moved"]);
    expect(parts.question.context).toBeUndefined();
  });

  it("keeps an unreferenced context record on the saved side, the question without a note, or the note", () => {
    const savedRecord = fileRecord("saved-ctx");
    const newRecord = fileRecord("new-ctx");
    const withNote = splitSideQuestionDraft(
      draft("note\n\n/side q", [], [savedRecord, newRecord]),
      saved([], [savedRecord]),
    )!;
    expect(withNote.question.context?.records.map(({ contextId }) => contextId)).toEqual([
      "saved-ctx",
    ]);
    expect(withNote.note.context?.records.map(({ contextId }) => contextId)).toEqual(["new-ctx"]);

    const withoutNote = splitSideQuestionDraft(draft("/side q", [], [newRecord]))!;
    expect(withoutNote.question.context?.records.map(({ contextId }) => contextId)).toEqual([
      "new-ctx",
    ]);
    expect(withoutNote.note.context).toBeUndefined();
  });

  it("returns null when there is no question line", () => {
    expect(splitSideQuestionDraft(draft("note /side q", []))).toBeNull();
  });
});

describe("sameSideQuestionContent", () => {
  const left = fileAttachment("left");
  const right = fileAttachment("right");
  const first = fileRecord("first");
  const second = fileRecord("second");

  it("compares attachments and context as sets", () => {
    expect(
      sameSideQuestionContent(
        draft("/side q", [left, right], [first, second]),
        draft("/side q", [right, left], [second, first]),
      ),
    ).toBe(true);
  });

  it("detects a changed text, attachment or context", () => {
    expect(
      sameSideQuestionContent(
        draft("/side q", [left], [first]),
        draft("/side q edited", [left], [first]),
      ),
    ).toBe(false);
    expect(
      sameSideQuestionContent(
        draft("/side q", [left], [first]),
        draft("/side q", [left, right], [first]),
      ),
    ).toBe(false);
    expect(
      sameSideQuestionContent(
        draft("/side q", [left], [first]),
        draft("/side q", [left], [{ ...first, label: "changed" }]),
      ),
    ).toBe(false);
  });
});

describe("hasInlineSideMarker", () => {
  it("finds a command with whitespace inside a line", () => {
    expect(hasInlineSideMarker("apps/side q")).toBe(true);
    expect(hasInlineSideMarker("note /BTW q")).toBe(true);
  });

  it("ignores paths and longer words", () => {
    expect(hasInlineSideMarker("src/sidebar.tsx")).toBe(false);
    expect(hasInlineSideMarker("/sidesecret q")).toBe(false);
  });
});
