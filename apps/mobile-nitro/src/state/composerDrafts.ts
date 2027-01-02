import { useAtomValue } from "@effect/atom-react";
import {
  RestoredHeldMessage,
  withoutDeletedMessages,
  withRestoredHeldMessage,
} from "@t3tools/client-runtime/thread-policy-approval";
import {
  ForwardCompatibleArray,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  OrchestrationMessageContext,
  type ComposerContextRecord,
} from "@t3tools/contracts/composerContext";
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  createDraftSaveReporter,
  mergeSavedDraftAttachments,
  readSavedDrafts,
  UnreadableSavedDraft,
} from "@t3tools/client-runtime/state/saved-drafts";
import { draftsWithUnsentAhead, forgetUnsent } from "@t3tools/client-runtime/side-question-rules";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-i18n";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import { m } from "../i18n/messages.ts";
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import {
  discardAttachmentFiles,
  keepAttachmentFiles,
  SavedDraftAttachment,
} from "./attachmentCache.ts";
import { appAtomRegistry } from "./registry.ts";
import { eraseEnvironmentRewindCopies } from "./rewindCopies.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { composerDraftVersions, startComposerDraftVersions } from "./composerDraftVersions.ts";

/**
 * Composer text, context and unsent files live in a documents file so a draft survives relaunches
 * and cache purges. `composerAttachments.ts` manages the live files and upload state.
 */
const DRAFTS_FILE = "composer-drafts.json";
const SAVE_DELAY_MS = 300;

const NewChat = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  workspaceMode: Schema.NullOr(Schema.Literals(["local", "worktree"])),
  baseBranch: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.NullOr(Schema.Boolean),
  repositories: Schema.NullOr(Schema.Array(Schema.String)),
  pullRequestReference: Schema.optionalKey(Schema.String),
  captain: Schema.optionalKey(Schema.Boolean),
  group: Schema.optionalKey(ThreadGroup),
});

// What a new chat's composer holds only in memory: its model and permission picks and its files,
// whose copies leave the cache directory once the draft is saved.
const NewChatPicks = Schema.Struct({
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  attachments: Schema.Array(SavedDraftAttachment),
});

// An existing thread's unsent files. A new chat's are saved with its picks.
const DraftFiles = Schema.Struct({
  environmentId: EnvironmentId,
  attachments: Schema.Array(SavedDraftAttachment),
});

export interface ComposerDraft {
  readonly files?: typeof DraftFiles.Type;
  readonly newChat?: typeof NewChat.Type;
  readonly newChatFromCache?: true;
  readonly newChatPicks?: typeof NewChatPicks.Type;
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  /** The held approval messages put back in this draft, so a repeated restore is recognised. */
  readonly restoredMessages?: ReadonlyArray<RestoredHeldMessage>;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", records: [] };

const QUEUED_EDIT_MARKER = "~queued-edit~";

/** A queued message is edited in a draft of its own, so the thread's unsent draft survives it. */
export function queuedEditDraftKey(threadKey: string, runId: string): string {
  return `${threadKey}${QUEUED_EDIT_MARKER}${runId}`;
}

const draftFiles = (draft: Pick<ComposerDraft, "files" | "newChatPicks">) => [
  ...(draft.files?.attachments ?? []),
  ...(draft.newChatPicks?.attachments ?? []),
];

/** Records only back mention chips inside `text`, so whitespace-only text has no live draft. */
export function isEmptyComposerDraft(draft: ComposerDraft | undefined): boolean {
  return draft === undefined || draft.text.trim() === "";
}

const SavedDraft = Schema.Struct({
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  restoredMessages: Schema.optional(Schema.Array(RestoredHeldMessage)),
  files: Schema.optionalKey(DraftFiles),
  newChat: Schema.optionalKey(NewChat),
  newChatPicks: Schema.optionalKey(NewChatPicks),
});
const draftsDocument = <Draft extends Schema.Top>(draft: Draft) =>
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      drafts: Schema.Record(Schema.String, draft),
      unreadableDrafts: Schema.optionalKey(Schema.Array(UnreadableSavedDraft)),
    }),
  );
const decodeDocument = Schema.decodeUnknownOption(draftsDocument(Schema.Unknown));
const decodeDraft = Schema.decodeUnknownOption(SavedDraft);
const encodeDocument = Schema.encodeUnknownSync(draftsDocument(SavedDraft));
const decodeUnreadableAttachmentGroup = Schema.decodeUnknownOption(
  Schema.Struct({ attachments: ForwardCompatibleArray(SavedDraftAttachment) }),
);

const state = Atom.make<{
  readonly drafts: Readonly<Record<string, ComposerDraft>>;
  readonly ready: boolean;
}>({ drafts: {}, ready: false }).pipe(Atom.keepAlive, Atom.withLabel("nitro:composer-drafts"));

export const composerDraftsAtom = Atom.map(state, (value) => value.drafts);
export const composerDraftsReadyAtom = Atom.map(state, (value) => value.ready);

/** Messages that have not left yet. The file keeps them ahead of what was typed since. */
const unsentMessages = new Set<{
  readonly draftKey: string;
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}>();

// Drafts no composer can show. They are written back as they were read.
let unreadableDrafts: ReadonlyArray<UnreadableSavedDraft> = [];
let loading: Promise<void> | undefined;
let writes: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
let retryNeeded = false;
const reportDraftSave = createDraftSaveReporter(() => {
  void import("../ui/uikit.ts").then(({ showAlert }) =>
    showAlert(
      m(msg("Draft not saved")),
      m(msg("Storage may be full. Copy your text before you close T3 Code.")),
    ),
  );
});

function mergeNewChatPicks(
  existing: ComposerDraft["newChatPicks"],
  recovered: ComposerDraft["newChatPicks"],
): ComposerDraft["newChatPicks"] {
  if (!existing || !recovered) return existing ?? recovered;
  return {
    ...recovered,
    ...existing,
    attachments: mergeSavedDraftAttachments(existing.attachments, recovered.attachments),
  };
}

function keepDraftFiles(drafts: ReadonlyArray<Pick<ComposerDraft, "files" | "newChatPicks">>) {
  void keepAttachmentFiles(drafts.flatMap(draftFiles));
}

function unreadableFiles(draft: UnreadableSavedDraft["draft"]) {
  if (typeof draft !== "object" || draft === null) return [];
  return [
    "files" in draft ? draft.files : undefined,
    "newChatPicks" in draft ? draft.newChatPicks : undefined,
  ].flatMap(
    (group) => Option.getOrUndefined(decodeUnreadableAttachmentGroup(group))?.attachments ?? [],
  );
}

function load() {
  loading ??= readDocumentFileMovedFromCache(t3Platform(), DRAFTS_FILE)
    .catch(() => undefined)
    .then((raw) => {
      const document = raw === undefined ? undefined : decodeDocument(raw);
      const saved: Record<string, ComposerDraft> = {};
      if (document?._tag === "Some") {
        const read = readSavedDrafts(document.value, decodeDraft);
        unreadableDrafts = read.unreadableDrafts;
        for (const [key, draft] of read.drafts) {
          const records = draft.context?.records ?? [];
          const existing = saved[key];
          const newChat = existing?.newChat ?? draft.newChat;
          const restoredMessages = [
            ...(existing?.restoredMessages ?? []),
            ...(draft.restoredMessages ?? []),
          ];
          const files =
            existing?.files && draft.files
              ? {
                  ...existing.files,
                  attachments: mergeSavedDraftAttachments(
                    existing.files.attachments,
                    draft.files.attachments,
                  ),
                }
              : (existing?.files ?? draft.files);
          const newChatPicks = mergeNewChatPicks(existing?.newChatPicks, draft.newChatPicks);
          saved[key] = {
            ...(existing ? putAhead(existing, draft.text, records) : { text: draft.text, records }),
            ...(files ? { files } : {}),
            ...(newChat ? { newChat, newChatFromCache: true } : {}),
            ...(newChatPicks ? { newChatPicks } : {}),
            ...(restoredMessages.length ? { restoredMessages } : {}),
          };
        }
      }
      // Edits made before the file was read win over what it holds.
      const current = appAtomRegistry.get(state).drafts;
      const drafts = { ...saved, ...current };
      // An edit of a queued message ends with the app, so the draft it left goes back to its
      // thread's composer when that is empty and is dropped otherwise.
      for (const [key, draft] of Object.entries(saved)) {
        const marker = key.indexOf(QUEUED_EDIT_MARKER);
        if (marker === -1 || key in current) continue;
        delete drafts[key];
        const threadKey = key.slice(0, marker);
        // Attachment chips with no record are the queued message's own, which stay with it.
        const recordIds = new Set(draft.records.map((record) => record.contextId));
        const text = replaceComposerContextReferences(draft.text, (reference) =>
          (reference.kind === "file" || reference.kind === "image") &&
          !recordIds.has(reference.contextId)
            ? ""
            : reference.source,
        );
        // The thread's own unsent files stay with it.
        if (isEmptyComposerDraft(drafts[threadKey])) {
          drafts[threadKey] = { ...drafts[threadKey], ...draft, text };
        }
      }
      appAtomRegistry.set(state, { drafts, ready: true });
      // Earlier builds left these files in the cache.
      keepDraftFiles(Object.values(drafts));
      void keepAttachmentFiles(unreadableDrafts.flatMap(({ draft }) => unreadableFiles(draft)));
    })
    // Every draft is also kept as versions, through the active composer.drafts history.
    .then(() =>
      startComposerDraftVersions<ComposerDraft>({
        readDrafts: () => appAtomRegistry.get(state).drafts,
        contentOf: draftVersionContent,
        applyVersion: applyDraftVersion,
        // Every Nitro draft key starts with its environment.
        partitionOf: (key) => key.slice(0, Math.max(0, key.indexOf(":"))),
      }),
    );
  return loading;
}

function save() {
  // After the read, so a save never drops drafts the file holds.
  writes = writes
    .then(load)
    .then(() => {
      const current = draftsWithUnsentAhead(
        appAtomRegistry.get(state).drafts,
        unsentMessages,
        (draft, { text, records }) => putAhead(draft ?? EMPTY_DRAFT, text, records),
      );
      const drafts = Object.fromEntries(
        Object.entries(current).flatMap(([key, draft]) =>
          isEmptyComposerDraft(draft) && draftFiles(draft).length === 0
            ? []
            : [
                [
                  key,
                  {
                    text: draft.text,
                    ...(draft.restoredMessages && {
                      restoredMessages: withoutDeletedMessages(draft.restoredMessages, draft.text),
                    }),
                    ...(draft.files ? { files: draft.files } : {}),
                    ...(draft.newChat ? { newChat: draft.newChat } : {}),
                    ...(draft.newChatPicks ? { newChatPicks: draft.newChatPicks } : {}),
                    // One draft over the limit would stop the save of all of them.
                    ...(draft.records.length > 0
                      ? {
                          context: {
                            version: 1 as const,
                            records: draft.records.slice(0, COMPOSER_CONTEXT_MAX_RECORDS),
                          },
                        }
                      : {}),
                  },
                ] as const,
              ],
        ),
      );
      return t3Platform()
        .writeDocumentFile(
          DRAFTS_FILE,
          encodeDocument({
            version: 1,
            drafts,
            ...(unreadableDrafts.length > 0 ? { unreadableDrafts } : {}),
          }),
        )
        .then(() => {
          retryNeeded = false;
          reportDraftSave(true);
          keepDraftFiles(Object.values(drafts));
          savedDrafts = drafts;
          for (const listener of saveListeners) listener();
        });
    })
    // A failed write leaves the draft in memory; the next edit or flush writes again.
    .catch(() => {
      retryNeeded = true;
      reportDraftSave(false);
    });
}

/** What the drafts file held after the last write that succeeded. */
let savedDrafts: Readonly<Record<string, { readonly restoredMessages?: unknown }>> = {};
const saveListeners = new Set<() => void>();

/** Whether the drafts file holds the record of the message `approvalId` restored into `key`. */
export function restoredMessageIsSaved(key: string, approvalId: string): boolean {
  const restored = savedDrafts[key]?.restoredMessages;
  return (
    Array.isArray(restored) &&
    restored.some((entry) => (entry as { readonly approvalId?: unknown }).approvalId === approvalId)
  );
}

/** Runs after each successful save of the drafts. */
export function onComposerDraftsSaved(listener: () => void): () => void {
  saveListeners.add(listener);
  return () => saveListeners.delete(listener);
}

function scheduleSave() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    composerDraftVersions()?.sync();
    save();
  }, SAVE_DELAY_MS);
}

/** Writes a pending save now, before the OS can suspend the app ahead of its timer. */
export function flushComposerDrafts(): Promise<void> {
  if (timer !== undefined || retryNeeded) {
    clearTimeout(timer);
    timer = undefined;
    save();
  }
  return writes;
}

/** A draft as a version: what its file holds of it. A draft the file would not keep has none. */
function draftVersionContent(draft: ComposerDraft) {
  if (isEmptyComposerDraft(draft) && !draft.newChatPicks?.attachments.length) return undefined;
  return {
    text: draft.text,
    ...(draft.records.length > 0
      ? {
          context: {
            version: 1 as const,
            records: draft.records.slice(0, COMPOSER_CONTEXT_MAX_RECORDS),
          },
        }
      : {}),
    ...(draft.restoredMessages && { restoredMessages: draft.restoredMessages }),
    ...(draft.newChat ? { newChat: draft.newChat } : {}),
    ...(draft.newChatPicks ? { newChatPicks: draft.newChatPicks } : {}),
    // A thread's files stay in its attachment cache; a new chat's picks are its version's files,
    // so a discard keeps them while another version names them.
    attachments: draft.newChatPicks?.attachments ?? [],
  };
}

/** Puts a version in its composer, read as the drafts file is; or empties the composer. */
function applyDraftVersion(key: string, content: unknown): boolean {
  if (content === undefined) {
    update(key, (draft) => ({ ...draft, text: "", records: [] }));
    return true;
  }
  const decoded = decodeDraft(content);
  if (decoded._tag === "None") return false;
  const { context, ...saved } = decoded.value;
  update(key, (draft) => ({ ...draft, ...saved, records: context?.records ?? [] }));
  return true;
}

function update(key: string, transform: (draft: ComposerDraft) => ComposerDraft) {
  void load();
  const current = appAtomRegistry.get(state);
  appAtomRegistry.set(state, {
    ...current,
    drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_DRAFT) },
  });
  scheduleSave();
}

export function readComposerDraft(key: string): ComposerDraft {
  return appAtomRegistry.get(state).drafts[key] ?? EMPTY_DRAFT;
}

/** Resolves once the saved drafts file has been read into memory. */
export function waitForComposerDraftsLoaded(): Promise<void> {
  return load();
}

/** Whether the saved drafts have been read, so a composer that mounted earlier can take its own. */
export function useComposerDraftsReady(): boolean {
  void load();
  return useAtomValue(state, (value) => value.ready);
}

export function setNewChatTarget(
  target: typeof NewChat.Type,
  picks: typeof NewChatPicks.Type,
): void {
  const key = `${target.environmentId}:${target.threadId}`;
  update(key, ({ files: _files, ...draft }) => ({
    ...draft,
    newChat: target,
    newChatPicks: picks,
  }));
}

/**
 * Saves an existing thread's unsent files with its draft, as apps/mobile does, so they are still
 * attached after a relaunch. A queued message's edit ends with the app and saves none.
 */
export function setComposerDraftFiles(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<typeof SavedDraftAttachment.Type>,
): void {
  if (key.includes(QUEUED_EDIT_MARKER)) return;
  if (attachments.length === 0 && readComposerDraft(key).files === undefined) return;
  update(key, ({ files: _files, ...draft }) =>
    attachments.length === 0 ? draft : { ...draft, files: { environmentId, attachments } },
  );
}

export function forgetNewChatTarget(key: string): void {
  const { newChat, newChatPicks } = readComposerDraft(key);
  if (newChat === undefined && newChatPicks === undefined) return;
  update(
    key,
    ({ newChat: _target, newChatFromCache: _cached, newChatPicks: _picks, ...draft }) => draft,
  );
}

export function setComposerDraftText(key: string, text: string): void {
  if (readComposerDraft(key).text === text) return;
  composerDraftVersions()?.edited();
  update(key, (draft) => ({ ...draft, text }));
}

/**
 * Adds the record a mention chip names; false when the draft already holds as many records as a
 * message can carry. A record already attached is replaced, so a renamed thread sends its new title.
 */
export function addComposerDraftRecord(key: string, record: ComposerContextRecord): boolean {
  const { records } = readComposerDraft(key);
  const attached = records.some((existing) => existing.contextId === record.contextId);
  if (!attached && records.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  update(key, (draft) => ({
    ...draft,
    records: attached
      ? draft.records.map((existing) =>
          existing.contextId === record.contextId ? record : existing,
        )
      : [...draft.records, record],
  }));
  return true;
}

/** The records whose chips `text` still names, as the context its send carries. */
export function composerDraftContext(
  key: string,
  text: string,
): ReadonlyArray<ComposerContextRecord> {
  const named = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  return readComposerDraft(key).records.filter((record) => named.has(record.contextId));
}

export function clearComposerDraft(key: string): void {
  const draft = readComposerDraft(key);
  if (draft.text === "" && draft.records.length === 0 && !draft.restoredMessages) return;
  update(key, ({ text: _text, records: _records, restoredMessages: _restored, ...newChat }) => ({
    ...EMPTY_DRAFT,
    ...newChat,
  }));
}

/** Keeps a sent message in the file, though its composer is clear, until the returned call. */
export function keepUnsentMessage(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): () => void {
  const message = { draftKey: key, text, records };
  unsentMessages.add(message);
  scheduleSave();
  return () => {
    if (unsentMessages.delete(message)) scheduleSave();
  };
}

/** Moves `from`'s text and records over `to`'s, e.g. an edit whose queued message started. */
export function moveComposerDraft(from: string, to: string): void {
  const { files: _sourceFiles, ...draft } = readComposerDraft(from);
  update(to, ({ files }) => (files === undefined ? draft : { ...draft, files }));
  clearComposerDraft(from);
}

// A removed environment's drafts go with it, its threads' and their queued edits'.
clearWhenEnvironmentRemoved(async (environmentId) => {
  await load();
  forgetUnsent(unsentMessages, (draftKey) => draftKey.startsWith(`${environmentId}:`));
  // Its drafts' versions go first, so the files below are no longer kept for them.
  composerDraftVersions()?.erasePartition(environmentId);
  // And the messages its rewinds took out, which no draft holds.
  void eraseEnvironmentRewindCopies(environmentId).catch(() => undefined);
  const current = appAtomRegistry.get(state);
  const drafts = { ...current.drafts };
  for (const [key, draft] of Object.entries(drafts)) {
    if (!key.startsWith(`${environmentId}:`)) continue;
    // A failed outbox read can leave cached files outside the live attachment map.
    discardAttachmentFiles(draftFiles(draft));
    delete drafts[key];
  }
  unreadableDrafts = unreadableDrafts.filter(({ key, draft }) => {
    if (!key.startsWith(`${environmentId}:`)) return true;
    discardAttachmentFiles(unreadableFiles(draft));
    return false;
  });
  appAtomRegistry.set(state, { ...current, drafts });
  scheduleSave();
});

function putAhead(
  draft: ComposerDraft,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): ComposerDraft {
  return {
    ...draft,
    text:
      text === "" || draft.text === text
        ? draft.text
        : draft.text === ""
          ? text
          : `${text}\n\n${draft.text}`,
    records: [
      ...records,
      ...draft.records.filter(
        (record) => !records.some((restored) => restored.contextId === record.contextId),
      ),
    ],
  };
}

/** Puts a failed send's text and records back ahead of any text and records added since. */
export function restoreComposerDraft(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): void {
  update(key, (draft) => putAhead(draft, text, records));
}

/** Puts a held approval message back ahead of anything typed since, and remembers that it did. */
export function addHeldMessageToComposerDraft(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
  restored: RestoredHeldMessage,
): void {
  update(key, (draft) => ({
    ...draft,
    text: [text, draft.text].filter((part) => part !== "").join("\n\n"),
    records: [
      ...records,
      ...draft.records.filter(
        (record) => !records.some((added) => added.contextId === record.contextId),
      ),
    ],
    restoredMessages: withRestoredHeldMessage(draft.restoredMessages, restored),
  }));
}

const freshSessionFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** Set while `/clear` is armed: the thread's next message starts a fresh provider session. */
export function freshSessionAtom(key: string) {
  return freshSessionFamily(key);
}

export function setFreshSessionPending(key: string, pending: boolean): void {
  appAtomRegistry.set(freshSessionFamily(key), pending);
}

const keepFullHistoryFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** apps/mobile's compact-before-send opt-out: the thread's next send keeps its full history. */
export function keepFullHistoryAtom(key: string) {
  return keepFullHistoryFamily(key);
}

export function setKeepFullHistory(key: string, keep: boolean): void {
  appAtomRegistry.set(keepFullHistoryFamily(key), keep);
}

const sentOverSuggestionFamily = Atom.family((_key: string) =>
  Atom.make<RunId | null>(null).pipe(Atom.keepAlive),
);

/**
 * The run whose suggestion showed when the thread's last message went out. The thread looks idle
 * until its new run arrives, so that run's suggestion stays hidden, also in a composer mounted
 * meanwhile.
 */
export function sentOverSuggestionAtom(key: string) {
  return sentOverSuggestionFamily(key);
}

export function setSentOverSuggestion(key: string, runId: RunId | null): void {
  appAtomRegistry.set(sentOverSuggestionFamily(key), runId);
}
