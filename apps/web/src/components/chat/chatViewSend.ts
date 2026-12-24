import {
  CommandId,
  type ComposerContextRecord,
  type ProjectKnowledgeContextRecord,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInteractionMode,
  type ScopedThreadRef,
  type ThreadId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts";
import {
  wasBootstrapThreadDeleted,
  wasBootstrapThreadNotCreated,
} from "@t3tools/client-runtime/errors";
import {
  heldMessageMissingFromDraft,
  type RestorableHeldMessage,
} from "@t3tools/client-runtime/thread-policy-approval";
import { Atom } from "effect/reactivity";
import { type M, getMessages, msg, plural, part } from "gt-react";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import {
  hasRewindCopy,
  holdRewindCopy,
  removeRewindCopy,
  type RewindCopy,
  rewindCopyErasures,
  saveRewindCopy,
} from "../../rewindCopies";
import { removeInlineContextReference } from "../../lib/composerContextReferences";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
} from "../../lib/attachmentUploadQueue";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { type ChatMessage } from "../../types";
import { randomUUID } from "~/lib/utils";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { newThreadId } from "~/lib/utils";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerFileNeedsReattach,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  composerTargetKey,
  draftSync,
  saveComposerDrafts,
  onComposerDraftsSaved,
  restoredMessageSaved,
  terminalContextDedupKey,
  useComposerDraftStore,
  DraftId,
} from "../../composerDraftStore";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { createModelSelection } from "@t3tools/shared/model";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";
import {
  formatOutgoingPrompt,
  getAntigravitySendBlockReason,
  resolveComposerInteractionMode,
  cloneComposerImageForRetry,
  type ComposerSendSnapshot,
  readFileAsDataUrl,
  prepareRevertedMessageAttachments,
  isRunRolledBack,
  isRewindFailedError,
  waitForRevertedMessage,
} from "../ChatView.logic";
import { readPreparedConnection } from "../../state/session";
import { recallComposerMessage } from "./composerPromptHistory";
import {
  asKnownContextRecord,
  fileContextReference,
  imageContextReference,
  isResponseContextRecord,
  isSameComposerContextPayload,
  previewAnnotationContextId,
  previewAnnotationContextReference,
  previewAnnotationFromRecord,
  reviewCommentContextId,
  reviewCommentContextReference,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
} from "../../lib/composerContextRecords";
import { elementContextToPreviewAnnotation } from "../../lib/elementContext";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import { formatInlineContextReference } from "../../lib/composerContextReferences";

// Kept per route so a send in flight, and the multiple-model selections, survive
// ChatView remounting while the user navigates.
export const draftFanoutSelectionsAtom = Atom.family((_routeKey: string) =>
  Atom.make<ReadonlyArray<ModelSelection> | null>(null).pipe(Atom.keepAlive),
);
const draftSendStateByRouteKey = new Map<
  string,
  {
    readonly sendInFlight: { current: boolean };
    readonly uncertainSubmissions: { current: Map<string, ThreadId> };
  }
>();
export function draftSendState(routeKey: string) {
  let state = draftSendStateByRouteKey.get(routeKey);
  if (!state) {
    state = { sendInFlight: { current: false }, uncertainSubmissions: { current: new Map() } };
    draftSendStateByRouteKey.set(routeKey, state);
  }
  return state;
}

/**
 * Starts one thread of a multiple-model send. A request that may have
 * reached the server before failing is remembered by `retryKey`, so sending
 * again cannot silently create a duplicate thread; its failure toast offers
 * to open that thread or to allow the retry.
 */
export async function startFanoutThread(input: {
  readonly retryKey: string;
  readonly model: string;
  readonly uncertainSubmissions: Map<string, ThreadId>;
  readonly start: (threadId: ThreadId) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly openThread: (threadId: ThreadId) => void;
}): Promise<boolean> {
  const m = await getMessages();
  const { retryKey, uncertainSubmissions } = input;
  const uncertainThreadId = uncertainSubmissions.get(retryKey);
  const targetThreadId = uncertainThreadId ?? newThreadId();
  let requestMayHaveStarted = false;
  try {
    if (uncertainThreadId) {
      throw new Error(
        m(
          msg(
            "The previous request may have started. Open its thread to check before sending again.",
          ),
        ),
      );
    }
    requestMayHaveStarted = true;
    const result = await input.start(targetThreadId);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      if (wasBootstrapThreadDeleted(error) || wasBootstrapThreadNotCreated(error)) {
        requestMayHaveStarted = false;
      }
      throw error;
    }
    return true;
  } catch (error) {
    if (requestMayHaveStarted && !uncertainSubmissions.has(retryKey)) {
      uncertainSubmissions.set(retryKey, targetThreadId);
    }
    const retainedThreadId = uncertainSubmissions.get(retryKey);
    const failureToastId = toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg`Could not start ${{ model: input.model }}`),
        description: error instanceof Error ? error.message : m(msg("Failed to send message.")),
        ...(retainedThreadId
          ? {
              timeout: 0,
              data: {
                secondaryActionProps: {
                  children: m(msg("Allow retry")),
                  onClick: () => {
                    void readLocalApi()
                      ?.dialogs.confirm(
                        m(
                          msg(
                            "The previous request may already be running. Check its thread first. Allow another send that could create a duplicate thread?",
                          ),
                        ),
                      )
                      .then(
                        (confirmed) => {
                          if (
                            confirmed &&
                            uncertainSubmissions.get(retryKey) === retainedThreadId
                          ) {
                            uncertainSubmissions.delete(retryKey);
                            toastManager.close(failureToastId);
                          }
                        },
                        () => undefined,
                      );
                  },
                },
              },
              actionProps: {
                children: m(msg("Open thread")),
                onClick: () => input.openThread(retainedThreadId),
              },
            }
          : {}),
      }),
    );
    return false;
  }
}

const isKnowledgeRecord = (
  record: ComposerContextRecord,
): record is ProjectKnowledgeContextRecord =>
  record.kind === "project-knowledge" && "knowledge" in record;

/** A message's page annotations as draft entries, with the attachment that is each one's screenshot. */
function annotationsForDraft(
  message: Pick<ChatMessage, "context">,
  held: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment | undefined>,
  draft: ComposerThreadDraftState | null,
) {
  const records = message.context?.records ?? [];
  const annotated = new Set(draft?.previewAnnotations.map(({ id }) => id));
  const taken = new Set([...annotated, ...(draft?.images ?? []).map(({ id }) => id)]);
  const heldIds = new Set(held.map((attachment) => attachment?.id));
  return records.flatMap((candidate) => {
    const record = asKnownContextRecord(candidate);
    if (record?.kind !== "preview-annotation" && record?.kind !== "element") return [];
    const imported =
      record.kind === "element"
        ? elementContextToPreviewAnnotation(record, randomUUID(), new Date().toISOString())
        : previewAnnotationFromRecord(record);
    // The draft may still hold this annotation's screenshot after losing the annotation.
    const free =
      !taken.has(imported.id) || (heldIds.has(imported.id) && !annotated.has(imported.id));
    const annotation = free ? imported : { ...imported, id: randomUUID() };
    taken.add(annotation.id);
    annotated.add(annotation.id);
    const screenshot =
      record.kind === "preview-annotation" && record.screenshotContextId
        ? records.find(({ contextId }) => contextId === record.screenshotContextId)
        : undefined;
    return [
      {
        contextId: record.contextId,
        annotation,
        screenshotId: screenshot && "attachmentId" in screenshot ? screenshot.attachmentId : null,
      },
    ];
  });
}

/**
 * Appends a sent message to a draft: its text with chips pointing at the draft's own copies of
 * its attachments, and the context those chips need. `files` are its attachments in order, and
 * `held` the ones the draft already has a copy of.
 */
function addSentMessageToDraft(input: {
  readonly message: Pick<ChatMessage, "text" | "context" | "attachments">;
  readonly files: ReadonlyArray<File>;
  readonly held?: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment | undefined>;
  readonly draftTarget: ScopedThreadRef | DraftId;
  readonly threadId: ThreadId;
}) {
  const { message, files, held: heldAttachments, draftTarget, threadId } = input;
  const store = useComposerDraftStore.getState();
  const images: ComposerImageAttachment[] = [];
  const restoredFiles: ComposerFileAttachment[] = [];
  const chipsByAttachmentId = new Map<string, string>();
  /** The draft's copy of each attachment, in the message's order. */
  const attachmentIds: string[] = [];
  const annotations = annotationsForDraft(
    message,
    heldAttachments ?? [],
    store.getComposerDraft(draftTarget),
  );
  files.forEach((file, index) => {
    const kept = heldAttachments?.[index];
    const keptFor = message.attachments?.[index];
    if (kept && keptFor) {
      const reference =
        kept.type === "image" ? imageContextReference(kept) : fileContextReference(kept);
      chipsByAttachmentId.set(keptFor.id, formatInlineContextReference(reference));
      attachmentIds.push(kept.id);
      return;
    }
    const original = message.attachments?.[index];
    const attachment = {
      // A screenshot belongs to the annotation whose id it has.
      id:
        annotations.find(
          (entry) => entry.screenshotId !== null && entry.screenshotId === original?.id,
        )?.annotation.id ?? randomUUID(),
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
    };
    attachmentIds.push(attachment.id);
    let reference;
    if (original?.type === "image") {
      const image = {
        ...attachment,
        type: "image" as const,
        previewUrl: URL.createObjectURL(file),
      };
      images.push(image);
      reference = imageContextReference(image);
    } else {
      const restoredFile = { ...attachment, type: "file" as const };
      restoredFiles.push(restoredFile);
      reference = fileContextReference(restoredFile);
    }
    if (original) chipsByAttachmentId.set(original.id, formatInlineContextReference(reference));
  });
  // The sent text names attachments by their old chip ids; point those chips at the copies.
  const attachmentChips = new Map(
    (message.context?.records ?? []).flatMap((record) => {
      const chip =
        (record.kind === "image" || record.kind === "file") && "attachmentId" in record
          ? chipsByAttachmentId.get(record.attachmentId)
          : undefined;
      return chip === undefined ? [] : [[record.contextId, chip] as const];
    }),
  );
  // Terminal excerpts go back as drafts; one the draft already holds keeps its chip.
  const heldTerminalContexts = store.getComposerDraft(draftTarget)?.terminalContexts ?? [];
  const terminalContexts: TerminalContextDraft[] = [];
  for (const candidate of message.context?.records ?? []) {
    const record = asKnownContextRecord(candidate);
    if (record?.kind !== "terminal") continue;
    const held = [...heldTerminalContexts, ...terminalContexts];
    const imported = terminalContextDraftFromRecord(record, threadId);
    const kept = held.find(
      (entry) => terminalContextDedupKey(entry) === terminalContextDedupKey(imported),
    );
    const restored =
      kept ??
      (held.some((entry) => entry.id === imported.id)
        ? { ...imported, id: randomUUID() }
        : imported);
    if (!kept) terminalContexts.push(restored);
    attachmentChips.set(
      record.contextId,
      formatInlineContextReference(terminalContextReference(restored)),
    );
  }
  // Diff comments go back as drafts; the store replaces by id, so a held id gets a fresh one.
  const heldReviewComments = store.getComposerDraft(draftTarget)?.reviewComments ?? [];
  const reviewComments: ReviewCommentContext[] = [];
  for (const candidate of message.context?.records ?? []) {
    const record = asKnownContextRecord(candidate);
    if (record?.kind !== "review-comment") continue;
    const imported = reviewCommentFromRecord(record);
    const restored = [...heldReviewComments, ...reviewComments].some(
      (entry) => entry.id === imported.id,
    )
      ? { ...imported, id: randomUUID() }
      : imported;
    reviewComments.push(restored);
    attachmentChips.set(
      record.contextId,
      formatInlineContextReference(reviewCommentContextReference(restored)),
    );
  }
  for (const { contextId, annotation } of annotations) {
    attachmentChips.set(
      contextId,
      formatInlineContextReference(previewAnnotationContextReference(annotation)),
    );
  }
  // A draft holds one selection of project knowledge, and a different one there is the user's.
  const currentKnowledge = store.getComposerDraft(draftTarget)?.knowledgeContexts?.[0];
  const knowledge = message.context?.records.find(isKnowledgeRecord);
  const placesKnowledge =
    knowledge !== undefined &&
    (currentKnowledge === undefined || isSameComposerContextPayload(currentKnowledge, knowledge));
  if (placesKnowledge) {
    attachmentChips.set(
      knowledge.contextId,
      formatInlineContextReference(currentKnowledge ?? knowledge),
    );
  }
  const currentPrompt = store.getComposerDraft(draftTarget)?.prompt ?? "";
  const { prompt: restoredPrompt, mentions } = recallComposerMessage(
    message,
    attachmentChips,
    true,
  );
  const nextPrompt =
    restoredPrompt.length === 0
      ? currentPrompt
      : currentPrompt.length > 0
        ? `${currentPrompt}\n\n${restoredPrompt}`
        : restoredPrompt;
  store.setPrompt(draftTarget, nextPrompt);
  // The restored prompt already carries the chips; these add only their records.
  store.addThreadContexts(draftTarget, mentions.threadContexts, { appendReference: false });
  store.addEnvironmentContexts(draftTarget, mentions.environmentContexts, {
    appendReference: false,
  });
  store.addTerminalContexts(
    draftTarget,
    terminalContexts.filter((context) =>
      restoredPrompt.includes(terminalContextReference(context).contextId),
    ),
    { appendReference: false },
  );
  for (const comment of reviewComments) {
    if (restoredPrompt.includes(reviewCommentContextId(comment.id))) {
      store.addReviewComment(draftTarget, comment, { appendReference: false });
    }
  }
  for (const { annotation } of annotations) {
    if (restoredPrompt.includes(previewAnnotationContextId(annotation.id))) {
      store.addPreviewAnnotation(draftTarget, annotation, { appendReference: false });
    }
  }
  if (
    placesKnowledge &&
    currentKnowledge === undefined &&
    restoredPrompt.includes(knowledge.contextId)
  ) {
    store.setKnowledgeContext(draftTarget, knowledge, { appendReference: false });
  }
  store.addImages(draftTarget, images, { allowDuplicates: true });
  store.addFiles(draftTarget, restoredFiles, { allowDuplicates: true });
  putBackReply(message, draftTarget);
  return { prompt: nextPrompt, text: restoredPrompt, attachmentIds };
}

/** A message as the draft remembers putting it back. */
type RestorableMessage = RewindCopy["message"];

const heldMessageMissing = (message: RestorableMessage, draftTarget: ScopedThreadRef | DraftId) => {
  const draft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
  const files = draft?.files ?? [];
  return {
    draftAttachmentCount: (draft?.images.length ?? 0) + files.length,
    ...heldMessageMissingFromDraft(message, {
      text: draft?.prompt ?? "",
      // A reload can leave only a file's row, which is not the file.
      attachments: [
        ...(draft?.images ?? []),
        ...files.filter((file) => !composerFileNeedsReattach(file)),
      ],
      restoredMessages: draft?.restoredMessages,
    }),
  };
};

/** The composer shows what a message replies to beside its text, and holds one reply at a time. */
function putBackReply(
  message: Pick<ChatMessage, "context">,
  draftTarget: ScopedThreadRef | DraftId,
) {
  const store = useComposerDraftStore.getState();
  const reply = message.context?.records.find(isResponseContextRecord);
  if (reply && !store.getComposerDraft(draftTarget)?.replyTo) store.setReplyTo(draftTarget, reply);
}

/** The labels of what the draft could not take from a message put back in it. */
export function messagePartsLeftOut(
  message: Pick<ChatMessage, "context">,
  draftTarget: ScopedThreadRef | DraftId,
): ReadonlyArray<string> {
  const draft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
  return (message.context?.records ?? []).flatMap((record) => {
    const known = asKnownContextRecord(record);
    const knowledge = draft?.knowledgeContexts?.[0];
    const isLeftOut =
      known === undefined || known.kind === "mention" || known.kind === "skill"
        ? true
        : known.kind === "response"
          ? draft?.replyTo?.contextId !== known.contextId
          : known.kind === "project-knowledge" &&
            !(knowledge && isSameComposerContextPayload(knowledge, known));
    return isLeftOut ? [record.label] : [];
  });
}

function leftOutNotice(m: M, ...restored: Parameters<typeof messagePartsLeftOut>): string | null {
  const items = messagePartsLeftOut(...restored).join(", ");
  return items === "" ? null : m(msg`The composer could not take back: ${{ items }}`);
}

/** Whether the attachments of `message` that the draft does not hold still fit in it. */
function hasRoomFor(message: RestorableMessage, draftTarget: ScopedThreadRef | DraftId): boolean {
  const { draftAttachmentCount, earlier, held } = heldMessageMissing(message, draftTarget);
  const rows = new Set(
    useComposerDraftStore
      .getState()
      .getComposerDraft(draftTarget)
      ?.files.map(({ id }) => id),
  );
  // A file whose row lost its contents goes back in that row.
  const added = held.filter(
    (attachment, index) =>
      attachment === undefined && !rows.has(earlier?.attachmentIds[index] ?? ""),
  ).length;
  return draftAttachmentCount + added <= PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
}

/**
 * Adds what the draft is missing of `message` after anything typed since, remembers it there, and
 * returns the draft's prompt. `files` are all of the message's attachments.
 */
function putBackMissing(input: {
  readonly message: RestorableMessage;
  readonly files: ReadonlyArray<File>;
  readonly draftTarget: ScopedThreadRef | DraftId;
  readonly threadId: ThreadId;
}): string {
  const { message, files, draftTarget, threadId } = input;
  const store = useComposerDraftStore.getState();
  heldMessageMissing(message, draftTarget).earlier?.attachmentIds.forEach((id, index) => {
    const file = files[index];
    if (file) store.reattachFile(draftTarget, id, file);
  });
  const missing = heldMessageMissing(message, draftTarget);
  if (missing.complete) {
    putBackReply(message, draftTarget);
  } else {
    const placed = addSentMessageToDraft({
      message: { ...message, text: missing.text, attachments: [...message.attachments] },
      files,
      held: missing.held,
      draftTarget,
      threadId,
    });
    store.addRestoredMessage(draftTarget, missing.restoredBy(placed));
  }
  return useComposerDraftStore.getState().getComposerDraft(draftTarget)?.prompt ?? "";
}

/**
 * Adds what the draft is missing of a held message, and returns the draft's prompt. Null when its
 * attachments do not fit. `files` are all of its attachments.
 */
export function addHeldMessageToDraft(input: {
  readonly message: RestorableHeldMessage;
  readonly files: ReadonlyArray<File>;
  readonly draftTarget: ScopedThreadRef;
}): string | null {
  const { message, draftTarget } = input;
  if (!hasRoomFor(message, draftTarget)) return null;
  return putBackMissing({ ...input, threadId: draftTarget.threadId });
}

/**
 * Puts the message an ended approval held back into the thread's draft, after anything typed
 * since and without repeating what the draft still holds. Returns the restored prompt, with a
 * notice when the draft could not take all of it, or the error to show. On error the draft keeps
 * what it had.
 */
export async function restoreHeldMessage(input: {
  readonly message: RestorableHeldMessage;
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ScopedThreadRef;
  readonly composerHasPendingAttachments: boolean;
  readonly createAssetUrl: Parameters<
    typeof prepareRevertedMessageAttachments
  >[0]["createAssetUrl"];
}): Promise<
  | { readonly error: string; readonly prompt?: never }
  | { readonly error: null; readonly prompt: string; readonly notice: string | null }
> {
  const m = await getMessages();
  const { environmentId, draftTarget, message } = input;
  const restored = (prompt: string) => ({
    error: null,
    prompt,
    notice: leftOutNotice(m, message, draftTarget),
  });
  try {
    if (heldMessageMissing(message, draftTarget).complete) {
      return restored(addHeldMessageToDraft({ message, files: [], draftTarget }) ?? "");
    }
    if (input.composerHasPendingAttachments) {
      throw new Error(m(msg("Wait for attachments to finish preparing, then try again.")));
    }
    const connection = readPreparedConnection(environmentId);
    if (!connection) throw new Error(m(msg("The environment is not connected.")));
    const files = await prepareRevertedMessageAttachments({
      message: { attachments: [...message.attachments] },
      environmentId,
      httpBaseUrl: connection.httpBaseUrl,
      createAssetUrl: input.createAssetUrl,
    });
    // Read again: another restore may have finished while these files loaded.
    const prompt = addHeldMessageToDraft({ message, files, draftTarget });
    if (prompt === null) {
      throw new Error(
        m(msg("Make room for this message's attachments in the composer, then try again.")),
      );
    }
    return restored(prompt);
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : m(msg("Could not put the message back.")),
    };
  }
}

/** Why no copy could be saved, so nothing was rewound, and what helps. */
function unsavedCopyMessage(error: unknown) {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "QuotaExceededError") {
    return msg(
      "Nothing was rewound: this browser has no room to keep a copy of the message. Free up disk space and try again, or copy the message's text and send it as a new message.",
    );
  }
  if (
    typeof indexedDB === "undefined" ||
    name === "SecurityError" ||
    name === "InvalidStateError"
  ) {
    return msg(
      "Nothing was rewound: this browser does not let T3 Code keep a copy of the message. Allow it to save site data or leave private browsing, then try again.",
    );
  }
  return msg(
    "Nothing was rewound: a copy of the message could not be saved. Reload this page and try again.",
  );
}

/**
 * Puts the message of `copy` in the composer as a version of its own, and removes the copy once that
 * is saved. Writes nothing when the copy is gone or was put back elsewhere, and `keepsText` leaves
 * text in the composer alone. Returns the prompt, or why the copy stays.
 */
async function putBackCopy(
  copy: RewindCopy,
  draftTarget: ScopedThreadRef | DraftId,
  keepsText: boolean,
): Promise<{ readonly prompt: string } | "attachments" | "unsaved" | "used" | "kept"> {
  const { commandId, message, files, threadId } = copy;
  if (!(await hasRewindCopy(commandId))) return "used";
  const id = `rewind-${commandId}`;
  const isUsed = draftSync.isUsed(id);
  const { earlier, hasText } = heldMessageMissing(message, draftTarget);
  // Words that the user changed since stay changed.
  const isEdited = isUsed && earlier !== undefined && !hasText;
  if (!hasText && !isEdited) {
    const reason = isUsed
      ? "used"
      : draftSync.startOwn(composerTargetKey(draftTarget), id, keepsText);
    if (reason) return reason;
  }
  if (!isEdited) putBackMissing({ message, files, draftTarget, threadId });
  const prompt = useComposerDraftStore.getState().getComposerDraft(draftTarget)?.prompt ?? "";
  saveComposerDrafts();
  holdRewindCopy(commandId, true);
  let wordsSaved = false;
  const settle = () => {
    const saved = restoredMessageSaved(draftTarget, message.approvalId);
    wordsSaved ||= saved === "words" || saved === "all";
    // Attachments are saved a little later. Once the words were, a user who sends or clears the
    // draft before that has the message in hand.
    if (saved === "no" || saved === "words") return;
    stop();
    const done = wordsSaved ? removeRewindCopy(commandId) : Promise.resolve();
    void done.catch(() => undefined).finally(() => holdRewindCopy(commandId, false));
  };
  const stop = onComposerDraftsSaved(settle);
  settle();
  return { prompt };
}

/**
 * Puts a message left over from a rewind back in the composer, for the user who asked for it.
 * Returns its prompt, with a notice when it could not take everything, or the error to show.
 */
export async function putBackRewindCopy(input: {
  readonly copy: RewindCopy;
  readonly draftTarget: ScopedThreadRef;
  readonly composerHasPendingAttachments: boolean;
}): Promise<
  | { readonly error: string; readonly prompt?: never }
  | { readonly error: null; readonly prompt: string | null; readonly notice: string | null }
> {
  const m = await getMessages();
  const { copy, draftTarget } = input;
  const placed = input.composerHasPendingAttachments
    ? "attachments"
    : await putBackCopy(copy, draftTarget, false);
  if (placed === "attachments")
    return { error: m(msg("Wait for attachments to finish preparing, then try again.")) };
  if (placed === "unsaved")
    return { error: m(msg("Your text here is not saved yet, so it stays.")) };
  // Its card goes with the next read.
  if (typeof placed === "string") return { error: null, prompt: null, notice: null };
  return { error: null, ...placed, notice: leftOutNotice(m, copy.message, draftTarget) };
}

/**
 * Reverts the thread to before `message`, and puts back in the draft what it can hold and lacks.
 * A copy is saved before the server is asked, because the page can close at any moment after that.
 * The copy is the token: the draft gets the message only while it exists. An error with a prompt
 * means the rewind may still go through. Without a prompt, the draft was left alone.
 */
export async function rewindToMessage(input: {
  readonly message: ChatMessage;
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly turnCount: number;
  readonly restoreFiles: boolean;
  readonly checkpoint: ReturnType<typeof findRevertCheckpoint>;
  readonly draftTarget: ScopedThreadRef | DraftId;
  readonly composerHasPendingAttachments: boolean;
  readonly createAssetUrl: Parameters<
    typeof prepareRevertedMessageAttachments
  >[0]["createAssetUrl"];
  readonly revertThreadCheckpoint: (value: {
    environmentId: EnvironmentId;
    input: {
      commandId: CommandId;
      threadId: ThreadId;
      turnCount: number;
      restoreFiles: boolean;
      checkpointId?: string;
      scopeId?: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}): Promise<{ readonly error: string | null; readonly prompt?: string }> {
  const m = await getMessages();
  const { message, environmentId, draftTarget } = input;
  const erasures = rewindCopyErasures();
  let copy: RewindCopy | null = null;
  // Until the server is asked, nothing can have been rewound.
  let wasRefused = true;
  try {
    if (input.composerHasPendingAttachments) {
      throw new Error(m(msg("Wait for attachments to finish preparing before rewinding.")));
    }
    const connection = readPreparedConnection(environmentId);
    if (!connection) throw new Error(m(msg("The environment is not connected.")));
    const files = await prepareRevertedMessageAttachments({
      message,
      environmentId,
      httpBaseUrl: connection.httpBaseUrl,
      createAssetUrl: input.createAssetUrl,
    });
    const restorable: RestorableMessage = {
      approvalId: `rewind:${message.id}`,
      text: message.text,
      ...(message.context && { context: message.context }),
      attachments: message.attachments ?? [],
    };
    const commandId = CommandId.make(randomUUID());
    const saving = { commandId, ...input.routeThreadRef, message: restorable, files };
    holdRewindCopy(commandId, true);
    await saveRewindCopy(saving, erasures).catch((error: unknown) => {
      holdRewindCopy(commandId, false);
      throw new Error(m(unsavedCopyMessage(error)));
    });
    copy = saving;
    let lostReply: string | null = null;
    const unrestored = await waitForRevertedMessage(
      input.routeThreadRef,
      input.turnCount,
      commandId,
      async () => {
        wasRefused = false;
        const result = await input.revertThreadCheckpoint({
          environmentId,
          input: {
            commandId,
            threadId: input.threadId,
            turnCount: input.turnCount,
            restoreFiles: input.restoreFiles,
            ...(input.checkpoint === undefined
              ? {}
              : { checkpointId: input.checkpoint.id, scopeId: input.checkpoint.scopeId }),
          },
        });
        // Only an error the server or this app returned says that nothing was rewound. A lost reply
        // is one too, but does not end the wait.
        wasRefused =
          result._tag === "Failure" &&
          result.cause.reasons.every((reason) => reason._tag === "Fail");
        if (result._tag === "Success") return;
        const failure = squashAtomCommandFailure(result);
        if (isAtomCommandOutcomeUnknown(result)) {
          lostReply =
            failure instanceof Error ? failure.message : m(msg("Failed to revert thread state."));
        }
        throw failure;
      },
    ).catch((error: unknown) => {
      if (lostReply !== null) return null;
      // The server accepted the request and then reported that it failed for good.
      if (isRewindFailedError(error)) {
        wasRefused = !isRunRolledBack(input.routeThreadRef, message.runId);
      }
      throw error;
    });
    wasRefused = false;
    if (unrestored !== null && unrestored.length > 0) {
      toastManager.add({
        type: "warning",
        title: m(msg("Some repositories were not rewound")),
        description: m(
          msg`${plural(
            { count: unrestored.length },
            {
              one: part`${{ repositories: unrestored.join(", ") }} had no snapshot from before these turns, so it keeps the changes. Check the uncommitted changes there.`,
              other: part`${{ repositories: unrestored.join(", ") }} had no snapshot from before these turns, so they keep the changes. Check the uncommitted changes there.`,
            },
          )}`,
        ),
      });
    }
    const error =
      unrestored === null
        ? (lostReply ?? m(msg("Timed out waiting for the thread to rewind.")))
        : null;
    const placed = await putBackCopy(copy, draftTarget, true);
    if (typeof placed === "string") {
      holdRewindCopy(commandId, false);
      return { error };
    }
    const notice = leftOutNotice(m, message, draftTarget);
    if (notice !== null) toastManager.add({ type: "warning", title: notice });
    return { error, prompt: placed.prompt };
  } catch (error) {
    if (copy) {
      const { commandId } = copy;
      if (wasRefused) await removeRewindCopy(commandId).catch(() => undefined);
      holdRewindCopy(commandId, false);
    }
    return {
      error: error instanceof Error ? error.message : m(msg("Failed to revert thread state.")),
    };
  }
}

function withRestored<T>(
  existing: ReadonlyArray<T> | undefined,
  restored: ReadonlyArray<T>,
  key: (item: T) => string,
): T[] {
  const kept = existing ?? [];
  return [...kept, ...restored.filter((item) => !kept.some((other) => key(other) === key(item)))];
}

/**
 * Writes a failed send's composer contents back into its draft, after anything
 * typed since. Returns the restored images, which are fresh copies so their
 * preview URLs outlive the optimistic row that held the originals.
 */
export function restoreComposerDraft(
  draftTarget: ScopedThreadRef | DraftId,
  snapshot: ComposerSendSnapshot,
): ComposerImageAttachment[] {
  const store = useComposerDraftStore.getState();
  const current = store.getComposerDraft(draftTarget);
  const images = snapshot.images.map(cloneComposerImageForRetry);
  const currentKnowledge = current?.knowledgeContexts?.[0];
  const priorKnowledge = snapshot.knowledgeContexts?.[0];
  const restoredPrompt =
    currentKnowledge && priorKnowledge && currentKnowledge.contextId !== priorKnowledge.contextId
      ? removeInlineContextReference(snapshot.draftText, priorKnowledge.contextId).prompt
      : snapshot.draftText;
  store.setPrompt(
    draftTarget,
    current?.prompt.trim() ? `${current.prompt}\n\n${restoredPrompt}` : restoredPrompt,
  );
  store.setReplyTo(draftTarget, current?.replyTo ?? snapshot.replyTo);
  store.addImages(draftTarget, images);
  store.addFiles(draftTarget, snapshot.files);
  store.setTerminalContexts(
    draftTarget,
    withRestored(current?.terminalContexts, snapshot.terminalContexts, (context) => context.id),
  );
  store.setPreviewAnnotations(
    draftTarget,
    withRestored(current?.previewAnnotations, snapshot.previewAnnotations, (entry) => entry.id),
  );
  store.setReviewComments(
    draftTarget,
    withRestored(current?.reviewComments, snapshot.reviewComments, (comment) => comment.id),
  );
  store.setThreadContexts(
    draftTarget,
    withRestored(current?.threadContexts, snapshot.threadContexts, (record) => record.contextId),
  );
  if (!currentKnowledge && priorKnowledge) {
    store.setKnowledgeContext(draftTarget, priorKnowledge);
  }
  store.setEnvironmentContexts(
    draftTarget,
    withRestored(
      current?.environmentContexts,
      snapshot.environmentContexts,
      (record) => record.contextId,
    ),
  );
  return images;
}

export interface MultipleModelTarget {
  readonly selection: ModelSelection;
  readonly text: string;
  readonly interactionMode: ProviderInteractionMode;
}

/**
 * The thread each selected model starts for a multiple-model send, in
 * selection order, or why that model cannot take the message.
 */
export function resolveMultipleModelTargets(
  input: {
    readonly selections: ReadonlyArray<ModelSelection>;
    readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
    readonly messageText: string;
    readonly planModeEnabled: boolean;
    readonly interactionMode: ProviderInteractionMode;
  },
  m: M,
): Array<MultipleModelTarget | { readonly error: string }> {
  const { messageText, planModeEnabled } = input;
  return input.selections.map((selection) => {
    const provider = input.providerInstanceEntries.find(
      (entry) => entry.instanceId === selection.instanceId,
    );
    if (!provider?.enabled || !provider.isAvailable || provider.status !== "ready") {
      return { error: m(msg`Provider for ${{ model: selection.model }} is unavailable.`) };
    }
    const providerBlockReason = getAntigravitySendBlockReason(
      provider.snapshot,
      selection.model,
      m,
    );
    if (providerBlockReason) return { error: providerBlockReason };
    const providerState = getComposerProviderState({
      provider: provider.driverKind,
      model: selection.model,
      models: provider.models,
      modelOptions: selection.options,
      promptInjectionState: getComposerPromptInjectionState(messageText),
      planModeEnabled,
    });
    return {
      selection: createModelSelection(
        selection.instanceId,
        selection.model,
        providerState.modelOptionsForDispatch,
      ),
      text: formatOutgoingPrompt({
        provider: provider.driverKind,
        model: selection.model,
        models: provider.models,
        effort: providerState.promptEffort,
        text: messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      }),
      interactionMode: resolveComposerInteractionMode({
        planModeEnabled,
        provider: provider.snapshot,
        interactionMode: input.interactionMode,
      }).interactionMode,
    };
  });
}

/**
 * The attachments a turn sends: the server's upload records when it takes uploads, otherwise
 * images inlined as data URLs. Waits for in-flight uploads; rejects when one cannot go out.
 */
export function prepareTurnAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
  readonly usesAttachmentUploads: boolean;
  readonly draftTarget: ComposerThreadTarget;
}) {
  const { environmentId, usesAttachmentUploads, draftTarget } = input;
  return Promise.all(
    input.attachments.map(async (attachment) => {
      const m = await getMessages();
      if (usesAttachmentUploads) {
        await refreshExpiredAttachmentUploads({
          environmentId,
          images: [attachment],
          draftTarget,
        });
        const uploaded = getUploadedAttachments({ environmentId, images: [attachment] })?.[0];
        if (!uploaded) {
          throw new Error(m(msg`Attachment '${{ name: attachment.name }}' failed to upload.`));
        }
        return uploaded;
      }
      if (attachment.type !== "image") {
        throw new Error(m(msg("This server does not support file attachments.")));
      }
      return {
        type: "image" as const,
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        dataUrl: await readFileAsDataUrl(attachment.file),
        ...(attachment.source ? { source: attachment.source } : {}),
      };
    }),
  );
}
