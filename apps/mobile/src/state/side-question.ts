import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { parseSideChatCommand, splitSideQuestion } from "@t3tools/shared/composerTrigger";
import * as Equal from "effect/Equal";

import { referencedComposerContext } from "../lib/composerContext";

interface SideDraftAttachment {
  readonly id: string;
}

export interface SideQuestionContent<Attachment extends SideDraftAttachment = SideDraftAttachment> {
  readonly text: string;
  readonly context?: OrchestrationMessageContext;
  readonly attachments: ReadonlyArray<Attachment>;
}

interface SavedSideQuestion {
  readonly draft: SideQuestionContent;
}

export interface SideQuestionParts<Attachment extends SideDraftAttachment = SideDraftAttachment> {
  readonly note: SideQuestionContent<Attachment>;
  readonly question: SideQuestionContent<Attachment>;
}

function attachmentReferenceIds<Attachment extends SideDraftAttachment>(
  text: string,
  draft: SideQuestionContent<Attachment>,
): ReadonlySet<string> {
  const records = new Map(
    (draft.context?.records ?? []).map((record) => [record.contextId, record]),
  );
  const ids = new Set<string>();
  for (const reference of collectComposerContextReferences(text)) {
    const record = records.get(reference.contextId);
    if (record && "attachmentId" in record) ids.add(record.attachmentId);
    else if (draft.attachments.some((attachment) => attachment.id === reference.contextId))
      ids.add(reference.contextId);
  }
  return ids;
}

function partContext<Attachment extends SideDraftAttachment>(
  text: string,
  draft: SideQuestionContent<Attachment>,
  fallbackIds: ReadonlySet<string>,
): OrchestrationMessageContext | undefined {
  const referenced = new Set(
    referencedComposerContext(text, draft.context)?.records.map((record) => record.contextId) ?? [],
  );
  const records = (draft.context?.records ?? []).filter(
    (record) => referenced.has(record.contextId) || fallbackIds.has(record.contextId),
  );
  return records.length > 0 ? { version: 1, records } : undefined;
}

/** Splits the displayed draft into the note that stays and the question to send. */
export function splitSideQuestionDraft<Attachment extends SideDraftAttachment>(
  draft: SideQuestionContent<Attachment>,
  saved?: SavedSideQuestion,
): SideQuestionParts<Attachment> | null {
  const split = splitSideQuestion(draft.text);
  if (!split) return null;
  const questionRefs = attachmentReferenceIds(split.question, draft);
  const noteRefs = attachmentReferenceIds(split.note, draft);
  const savedAttachmentIds = new Set(saved?.draft.attachments.map((attachment) => attachment.id));
  const hasNote = split.note.trim().length > 0;
  const questionAttachments = draft.attachments.filter(
    (attachment) =>
      questionRefs.has(attachment.id) ||
      (!noteRefs.has(attachment.id) && (savedAttachmentIds.has(attachment.id) || !hasNote)),
  );
  const noteAttachments = draft.attachments.filter(
    (attachment) =>
      noteRefs.has(attachment.id) ||
      (!questionRefs.has(attachment.id) && !savedAttachmentIds.has(attachment.id) && hasNote),
  );

  const questionReferenced = new Set(
    referencedComposerContext(split.question, draft.context)?.records.map(
      (record) => record.contextId,
    ) ?? [],
  );
  const noteReferenced = new Set(
    referencedComposerContext(split.note, draft.context)?.records.map(
      (record) => record.contextId,
    ) ?? [],
  );
  const questionFallback = new Set<string>();
  const noteFallback = new Set<string>();
  for (const record of draft.context?.records ?? []) {
    if (questionReferenced.has(record.contextId) || noteReferenced.has(record.contextId)) continue;
    const savedHad =
      saved?.draft.context?.records.some((entry) => entry.contextId === record.contextId) ?? false;
    if (savedHad || !hasNote) questionFallback.add(record.contextId);
    else noteFallback.add(record.contextId);
  }

  const questionContext = partContext(split.question, draft, questionFallback);
  const noteContext = partContext(split.note, draft, noteFallback);
  return {
    note: {
      text: split.note,
      ...(noteContext ? { context: noteContext } : {}),
      attachments: noteAttachments,
    },
    question: {
      text: split.question,
      ...(questionContext ? { context: questionContext } : {}),
      attachments: questionAttachments,
    },
  };
}

/** Whether a question's text, attachments and context match, ignoring order. */
export function sameSideQuestionContent(
  left: SideQuestionContent,
  right: SideQuestionContent,
): boolean {
  if (left.text !== right.text) return false;
  const leftIds = new Set(left.attachments.map((attachment) => attachment.id));
  const rightIds = new Set(right.attachments.map((attachment) => attachment.id));
  if (leftIds.size !== rightIds.size || ![...leftIds].every((id) => rightIds.has(id))) return false;
  const leftRecords = left.context?.records ?? [];
  const remaining = [...(right.context?.records ?? [])];
  if (leftRecords.length !== remaining.length) return false;
  for (const record of leftRecords) {
    const index = remaining.findIndex((other) => Equal.equals(record, other));
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return true;
}

/** The question body without its command, used to recognize a deleted line break. */
export function savedSideQuestionPrompt(saved: SavedSideQuestion): string {
  return parseSideChatCommand(saved.draft.text)?.prompt ?? "";
}

function plainSideText(text: string): string {
  return replaceComposerContextReferences(text, () => " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function savedQuestionStillInText(text: string, saved: SavedSideQuestion): boolean {
  const prompt = savedSideQuestionPrompt(saved);
  if (prompt.length === 0) return false;
  const plainPrompt = plainSideText(prompt);
  return (
    text.includes(prompt) ||
    (plainPrompt.length > 0 &&
      (plainSideText(text).includes(plainPrompt) || text.includes(plainPrompt)))
  );
}

/** `/side` or `/btw` with whitespace after it inside a line (there is no question line then). */
export function hasInlineSideMarker(text: string): boolean {
  return /\/(?:side|btw)(?=\s|$)/i.test(text);
}
