import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import {
  applyShellStreamEvent,
  createEnvironmentSnapshotAtom,
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
} from "@t3tools/client-runtime/state/shell";
import {
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  ComposerContextId,
  type ComposerContextRecord,
  EnvironmentId,
  MessageId,
  OrchestrationV2DispatchCommandError,
  ProjectFactId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ShellSnapshot,
  type ModelSelection,
} from "@t3tools/contracts";
import { onTestFinished, vi } from "vite-plus/test";

import { buildIncomingShareDraft } from "../features/sharing/incoming-share-model";
import { composerContextSendBlockReason } from "../lib/composerContext";

const composerDraftFileMocks = vi.hoisted(() => {
  let document = JSON.stringify({ schemaVersion: 1, drafts: {} });
  let readError: Error | null = null;
  let writeError: Error | null = null;
  let releaseRead: (() => void) | null = null;
  let readBarrier = Promise.resolve();
  let nextWriteBarrier: Promise<void> | null = null;
  let onWrite: (() => void) | null = null;
  const writes: string[] = [];
  const readImage = vi.fn(async () => "YWJj");

  return {
    readImage,
    blockRead() {
      readBarrier = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
    },
    releaseRead() {
      releaseRead?.();
      releaseRead = null;
    },
    getDocument() {
      return document;
    },
    setDocument(value: unknown) {
      document = JSON.stringify(value);
    },
    setReadError(error: Error | null) {
      readError = error;
    },
    setWriteError(error: Error | null) {
      writeError = error;
    },
    setNextWriteBarrier(barrier: Promise<void> | null) {
      nextWriteBarrier = barrier;
    },
    setOnWrite(callback: (() => void) | null) {
      onWrite = callback;
    },
    getWrites(): ReadonlyArray<string> {
      return writes;
    },
    resetWrites() {
      writes.length = 0;
    },
    Directory: class {
      create() {}

      list() {
        return [];
      }
    },
    File: class {
      exists = true;
      size = 3;
      parentDirectory = null;
      uri = "file:///documents/attachment.png";

      create() {}

      async copy() {}

      moveSync() {}

      async text() {
        await readBarrier;
        if (readError) throw readError;
        return document;
      }

      async base64() {
        return readImage();
      }

      write(value: string) {
        if (writeError) {
          throw writeError;
        }
        if (nextWriteBarrier) {
          const barrier = nextWriteBarrier;
          nextWriteBarrier = null;
          return barrier.then(() => {
            document = value;
            writes.push(value);
            onWrite?.();
          });
        }
        document = value;
        writes.push(value);
        onWrite?.();
      }
    },
  };
});

const composerAttachmentCleanupMocks = vi.hoisted(() => ({
  remove: vi.fn(async (_uri: string) => undefined),
  releaseUploads: vi.fn(async () => undefined),
}));

const pickMedia = vi.hoisted(() => vi.fn());
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: pickMedia }));

const incomingShareStorageMocks = vi.hoisted(() => ({
  load: vi.fn<typeof import("../features/sharing/incoming-share-storage").loadIncomingShareDrafts>(
    async () => [],
  ),
}));

vi.mock("expo-file-system", () => ({
  Directory: composerDraftFileMocks.Directory,
  File: composerDraftFileMocks.File,
  FileMode: {},
  Paths: { document: { uri: "file:///documents" } },
}));

vi.mock("../lib/composerImages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/composerImages")>()),
  removePersistedComposerAttachmentFile: composerAttachmentCleanupMocks.remove,
}));

const uuid = vi.hoisted(() => vi.fn(() => "uuid"));
vi.mock("../lib/uuid", () => ({ uuidv4: uuid }));
vi.mock("./assets", () => ({ assetEnvironment: {} }));
vi.mock("./attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("./session", () => ({ environmentSession: {} }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  createEnvironmentRpcCommand: () => Symbol("rpc-command"),
  executeAtomQuery: () => {
    throw new Error("Unexpected network query in the inline read test");
  },
  runAtomCommand: () => {
    throw new Error("Unexpected network command in the inline read test");
  },
  settlePromise: async (run: () => Promise<unknown>) => ({
    _tag: "Success",
    value: await run(),
  }),
  squashAtomCommandFailure: (result: { readonly error: unknown }) => result.error,
}));

vi.mock("../lib/attachmentUpload", () => ({
  releasePendingAttachmentUploads: composerAttachmentCleanupMocks.releaseUploads,
}));

vi.mock("../features/sharing/incoming-share-storage", () => ({
  loadIncomingShareDrafts: incomingShareStorageMocks.load,
}));

import type { DraftComposerAttachment } from "../lib/composerImages";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import type { RestorableHeldMessage } from "@t3tools/client-runtime/thread-policy-approval";
import { heldMessageDraftContent } from "../lib/heldMessageDraft";
import { appAtomRegistry } from "./atom-registry";
import { moveQuestionAttachmentsToThread } from "./question-attachment-preparation";
import { startSavedSideChat } from "../features/threads/startSideChatTurn";
import { watchSideMessage } from "./side-message-lookup";
import { sideSendDraft, sendSideMessage, type SideMessageAttempt } from "./sent-side-messages";
import { threadOutboxManager } from "./thread-outbox";
import {
  appendComposerDraftAttachments,
  captureComposerDraftInsertion,
  countComposerDraftAttachmentsAfterSelection,
  getComposerDraftAfterSelection,
  archiveCloudComposerDrafts,
  clearComposerDraftContent,
  clearComposerDraftContentState,
  subscribeComposerDraftModelReconciliation,
  clearComposerDraftsEnvironment,
  composerDraftsAtom,
  composerDraftResetAtom,
  setFreshSessionPending,
  composerCloudDraftsAtom,
  createNewTaskDraft,
  createComposerDraftContextHistory,
  findLocalComposerClipboardAttachment,
  setComposerDraftContext,
  decodePersistedComposerState,
  ensureComposerDraftsLoaded,
  type ComposerDraft,
  findNewTaskDraftKeys,
  flushComposerDrafts,
  getComposerDraftSnapshot,
  mergeComposerDraftContentState,
  mergeComposerDraftContent,
  migrateLegacyNewTaskDraft,
  modelOptionMemoryAtom,
  releaseUnusedComposerAttachmentFiles,
  removeComposerDraftsForEnvironment,
  replaceComposerDraftAttachments,
  resetComposerDraftsLoadState,
  restoreCloudComposerDrafts,
  retargetNewTaskDraft,
  setComposerDraftText,
  settleSentSideMessage,
  cutComposerDraftImageIds,
  insertComposerDraftContext,
  rememberComposerDraftSelection,
  setComposerDraftAttachmentUpload,
  waitForComposerDraftsLoaded,
  stickyComposerModelSelectionAtom,
  undoComposerDraftMergeState,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

const DRAFT: ComposerDraft = {
  text: "hello",
  attachments: [],
};

afterEach(() => {
  vi.useRealTimers();
  resetComposerDraftsLoadState();
  composerDraftFileMocks.setDocument({ schemaVersion: 1, drafts: {} });
  composerDraftFileMocks.setReadError(null);
  composerDraftFileMocks.setWriteError(null);
  composerDraftFileMocks.setNextWriteBarrier(null);
  composerDraftFileMocks.setOnWrite(null);
  composerDraftFileMocks.resetWrites();
  composerDraftFileMocks.readImage.mockReset();
  composerDraftFileMocks.readImage.mockResolvedValue("YWJj");
  appAtomRegistry.set(composerDraftsAtom, {});
  appAtomRegistry.set(composerCloudDraftsAtom, { accountId: null, signedOut: {} });
  appAtomRegistry.set(stickyComposerModelSelectionAtom, null);
  appAtomRegistry.set(modelOptionMemoryAtom, {});
  appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
  composerAttachmentCleanupMocks.remove.mockClear();
  composerAttachmentCleanupMocks.releaseUploads.mockReset();
  composerAttachmentCleanupMocks.releaseUploads.mockResolvedValue(undefined);
  incomingShareStorageMocks.load.mockReset();
  incomingShareStorageMocks.load.mockResolvedValue([]);
});

function modelReconciliationHarness(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  initialStatus: EnvironmentShellStatus = "live",
) {
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  const flush = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
  };
  const selectedThreadId = ThreadId.make("another-selected-thread");
  const initialSnapshot: OrchestrationV2ShellSnapshot = {
    ...v2ShellSnapshot,
    threads: [
      { ...v2ThreadShell, id: threadId },
      { ...v2ThreadShell, id: selectedThreadId },
    ],
  };
  const shellStateAtom = Atom.make<EnvironmentShellState>({
    ...EMPTY_SHELL_STATE,
    snapshot: Option.some(initialSnapshot),
    status: initialStatus,
  });
  const shellResultAtom = Atom.map(shellStateAtom, AsyncResult.success);
  const snapshotAtom = createEnvironmentSnapshotAtom(() => shellResultAtom)(environmentId);
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]),
  });
  const noPendingThreadIdsAtom = Atom.make((): ReadonlySet<ThreadId> => new Set());
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    connectionPhaseAtom: () => Atom.make("connected" as const),
    snapshotAtom: () => snapshotAtom,
    shellStateAtom: () => Atom.make({ status: "live" as const, removedAt: new Map() }),
    threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  const selectedShell = shells.threadShellAtom({ environmentId, threadId: selectedThreadId });
  onTestFinished(registry.mount(selectedShell));
  onTestFinished(
    subscribeComposerDraftModelReconciliation({
      registry,
      threadShellAtom: shells.threadShellAtom,
      threadRefsAtom: shells.threadRefsAtom,
      shellStateAtom: () => shellResultAtom,
      pendingThreadIdsAtom: () => noPendingThreadIdsAtom,
    }),
  );
  flush();
  return {
    flush,
    setStatus(status: EnvironmentShellStatus) {
      registry.set(shellStateAtom, { ...registry.get(shellStateAtom), status });
      flush();
    },
    update(changes: Partial<OrchestrationV2ThreadShell>, status?: EnvironmentShellStatus) {
      const state = registry.get(shellStateAtom);
      const snapshot = Option.getOrThrow(state.snapshot);
      registry.set(shellStateAtom, {
        ...state,
        status: status ?? state.status,
        snapshot: Option.some(
          applyShellStreamEvent(snapshot, {
            kind: "thread.updated",
            location: "active",
            sequence: snapshot.snapshotSequence + 1,
            thread: { ...snapshot.threads[0]!, ...changes },
          }),
        ),
      });
      flush();
      expect(registry.get(selectedShell)?.id).toBe(selectedThreadId);
    },
    model: () => registry.get(shells.threadShellAtom({ environmentId, threadId }))!.modelSelection,
  };
}

describe("mobile composer drafts", () => {
  it.each([false])(
    "restores visible file chips from legacy drafts (archived: %s)",
    async (archived) => {
      const file = {
        type: "file" as const,
        id: "legacy-file",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 10,
        fileUri: "file:///notes.txt",
      };
      const image = { ...file, id: "photo", name: "photo.png", mimeType: "image/png" };
      const video = { ...file, id: "video", name: "clip.mp4", mimeType: "video/mp4" };
      const legacy = { text: "Review these", attachments: [file, image, video] };
      const document = {
        schemaVersion: 1,
        drafts: archived ? {} : { thread: legacy },
        ...(archived
          ? { signedOutDrafts: { account: { drafts: { thread: legacy }, queuedMessages: [] } } }
          : {}),
      };
      const decoded = decodePersistedComposerState(document);
      const restored = archived
        ? decoded.cloudDrafts.signedOut.account?.drafts.thread
        : decoded.drafts.thread;
      expect(restored?.text).toBe("Review these [notes.txt](t3-context://v1/file/legacy-file) ");
      expect(restored?.attachments).toEqual(legacy.attachments);
      expect(restored?.context?.records).toEqual([
        expect.objectContaining({ kind: "file", attachmentId: file.id }),
      ]);
      expect(
        decodePersistedComposerState({ schemaVersion: 1, drafts: { thread: restored } }).drafts
          .thread,
      ).toEqual(restored);
      appAtomRegistry.set(composerDraftsAtom, { thread: restored! });
      setComposerDraftText("thread", "Review these");
      expect(getComposerDraftSnapshot("thread").attachments).toEqual([image, video]);
      await releaseUnusedComposerAttachmentFiles([file]);
    },
  );
  it.each([true])(
    "restores deleted file chips and releases undo history (uploaded: %s)",
    async (uploaded) => {
      const key = "environment:undo-file";
      const file = {
        type: "file" as const,
        id: "undo-file",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        fileUri: "file:///documents/t3-composer-attachments/undo-file.txt",
        ...(uploaded
          ? {
              uploadedAttachmentId: "pending-upload",
              uploadEnvironmentId: EnvironmentId.make("environment"),
            }
          : {}),
      };
      appendComposerDraftAttachments(key, [file], { appendReference: true });
      const original = getComposerDraftSnapshot(key);
      const history = createComposerDraftContextHistory();
      const changeText = (text: string) => {
        const restored = history.restore(text, getComposerDraftSnapshot(key));
        setComposerDraftText(key, text);
        setComposerDraftContext(key, restored.context);
        appendComposerDraftAttachments(key, restored.attachments, { restore: true });
      };
      try {
        changeText("");
        expect(getComposerDraftSnapshot(key).attachments).toEqual([]);
        await releaseUnusedComposerAttachmentFiles([file]);
        expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalledWith(file.fileUri);
        changeText(original.text);
        expect(getComposerDraftSnapshot(key).context).toEqual(original.context);
        expect(getComposerDraftSnapshot(key).attachments).toEqual([
          { ...file, uploadedAttachmentId: undefined, uploadEnvironmentId: undefined },
        ]);
        changeText("");
        const environmentId = EnvironmentId.make("environment");
        expect(
          findLocalComposerClipboardAttachment([environmentId], environmentId, "pending-upload")
            ?.id,
        ).toBe(file.id);
      } finally {
        history.dispose();
      }
      await releaseUnusedComposerAttachmentFiles([file]);
      expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
    },
  );

  it("releases an inactive thread pick only after its queued model becomes durable", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const threadId = ThreadId.make("thread-1");
    const key = `${environmentId}:${threadId}`;
    const pick = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    setComposerDraftText(key, "keep this unsent follow-up");
    appendComposerDraftAttachments(
      key,
      [
        {
          type: "file",
          id: "file",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
          fileUri: "file:///notes.txt",
        },
      ],
      { appendReference: true },
    );
    updateComposerDraftSettings(key, {
      modelSelection: pick,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    const before = getComposerDraftSnapshot(key);
    const remoteKey = `environment-remote:${threadId}`;
    updateComposerDraftSettings(remoteKey, { modelSelection: pick });
    const remoteBefore = getComposerDraftSnapshot(remoteKey);
    const h = modelReconciliationHarness(environmentId, threadId);

    h.update({ status: "queued" });
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    h.update({
      status: "running",
      modelSelection: { ...pick, options: [{ id: "fastMode", value: false }] },
    });
    expect(getComposerDraftSnapshot(key)).toEqual({ ...before, modelSelection: undefined });
    expect(getComposerDraftSnapshot(remoteKey)).toEqual(remoteBefore);

    h.update({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      },
    });
    expect(getComposerDraftSnapshot(key).modelSelection ?? h.model()).toEqual(h.model());
    expect(getComposerDraftSnapshot(key)).toEqual({ ...before, modelSelection: undefined });
  });

  it("retains an unavailable provider pick through differing durable model updates", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const threadId = ThreadId.make("thread-1");
    const key = `${environmentId}:${threadId}`;
    const pick: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-secondary"),
      model: "gpt-5.5",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    };
    updateComposerDraftSettings(key, { modelSelection: pick });
    const before = getComposerDraftSnapshot(key);
    const h = modelReconciliationHarness(environmentId, threadId);
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    for (const modelSelection of [
      { ...pick, instanceId: ProviderInstanceId.make("codex") },
      { ...pick, model: "gpt-5.4" },
      { ...pick, options: [{ id: "reasoningEffort", value: "high" }] },
      {
        ...pick,
        options: [
          { id: "reasoningEffort", value: "low" },
          { id: "fastMode", value: true },
        ],
      },
    ]) {
      h.update({ modelSelection });
      expect(getComposerDraftSnapshot(key)).toEqual(before);
    }
    h.update({ modelSelection: { ...pick, options: pick.options!.toReversed() } });
    expect(appAtomRegistry.get(composerDraftsAtom)[key]).toBeUndefined();
  });

  it("drops chips and records for attachments a replace no longer keeps", () => {
    const key = "new-task:draft-1";
    const kept = {
      type: "file" as const,
      id: "kept-file",
      name: "kept.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      fileUri: "file:///kept.txt",
    };
    const dropped = {
      type: "file" as const,
      id: "dropped-file",
      name: "dropped.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      fileUri: "file:///dropped.txt",
    };
    appendComposerDraftAttachments(key, [kept, dropped], { appendReference: true });

    const before = getComposerDraftSnapshot(key);
    expect(before.text).toContain("dropped.txt");
    expect(before.context?.records).toHaveLength(2);

    replaceComposerDraftAttachments(key, [kept]);

    const after = getComposerDraftSnapshot(key);
    expect(after.attachments.map((attachment) => attachment.id)).toEqual([kept.id]);
    expect(after.text).not.toContain("dropped.txt");
    expect(after.context?.records.map((record) => record.contextId)).toEqual([
      before.context?.records[0]?.contextId,
    ]);
  });

  it.each([
    { name: "notes.txt", mimeType: "text/plain" },
    { name: "document-photo.png", mimeType: "image/png" },
  ])(
    "removes $name after its last reference is deleted, while retaining native images",
    async ({ name, mimeType }) => {
      const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
      onTestFinished(() => outboxLoad.mockRestore());
      const cleanup = Promise.withResolvers<void>();
      composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
        cleanup.resolve();
      });
      const key = "environment-1:remove-context-files";
      const file = {
        id: "file-1",
        type: "file" as const,
        name,
        mimeType,
        sizeBytes: 4,
        fileUri: `file:///${name}`,
      };
      const image = {
        ...file,
        id: "image-1",
        type: "image" as const,
        name: "image.png",
        mimeType: "image/png",
        fileUri: "file:///image.png",
        previewUri: "file:///image.png",
      };
      appendComposerDraftAttachments(key, [file, image], { appendReference: true });
      const fileLink = formatComposerContextReference(
        getComposerDraftSnapshot(key).context!.records[0]!,
      );
      setComposerDraftText(key, `${fileLink} ${fileLink}`);
      expect(getComposerDraftSnapshot(key).attachments).toEqual([file, image]);
      setComposerDraftText(key, fileLink);
      expect(getComposerDraftSnapshot(key).attachments).toEqual([file, image]);
      expect(
        countComposerDraftAttachmentsAfterSelection(key, {
          text: fileLink,
          start: 0,
          end: fileLink.length,
        }),
      ).toBe(1);
      setComposerDraftText(key, "plain text");
      expect(getComposerDraftSnapshot(key).attachments).toEqual([image]);
      await cleanup.promise;
    },
  );
  it.each(["environment-1:thread"])(
    "preserves the captured paste selection across async writes in %s",
    async (key) => {
      const file = {
        id: "paste",
        type: "file" as const,
        name: "pasted-text.txt",
        mimeType: "text/plain",
        sizeBytes: 40_000,
        fileUri: "file:///paste.txt",
      };
      setComposerDraftText(key, "before selected after");
      const insertion = captureComposerDraftInsertion(key, { start: 7, end: 15 });
      const write = Promise.withResolvers<typeof file>();
      const pending = write.promise.then((attachment) =>
        appendComposerDraftAttachments(key, [attachment], { appendReference: true, insertion }),
      );
      rememberComposerDraftSelection(key, insertion.text, { start: 0, end: 6 });
      rememberComposerDraftSelection("another-draft", "unrelated", { start: 0, end: 9 });
      write.resolve(file);
      expect(await pending).toBe(0);
      const draft = getComposerDraftSnapshot(key);
      expect(draft.text).toBe("before [pasted-text.txt](t3-context://v1/file/paste) after");
      expect(draft.attachments).toEqual([file]);
    },
  );

  describe("image chips without prompt text", () => {
    const image = {
      id: "photo",
      type: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 4,
      fileUri: "file:///photo.png",
      previewUri: "file:///photo.png",
    };
    const pickedImage = {
      id: "picked-image",
      type: "file" as const,
      name: "scan.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 4,
      fileUri: "file:///scan.jpg",
    };
    const video = {
      id: "clip",
      type: "file" as const,
      name: "clip.mp4",
      mimeType: "video/mp4",
      sizeBytes: 4,
      fileUri: "file:///clip.mp4",
    };
    const notes = {
      id: "notes",
      type: "file" as const,
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      fileUri: "file:///notes.txt",
    };
    const options = { appendReference: true, skipImageReferencesWithoutText: true } as const;

    it("adds image chips only once the prompt has text, and always chips other files", () => {
      const key = "environment-1:image-only-draft";
      expect(appendComposerDraftAttachments(key, [image, pickedImage, video, notes], options)).toBe(
        0,
      );
      const empty = getComposerDraftSnapshot(key);
      expect(empty.text).toBe(
        "[clip.mp4](t3-context://v1/file/clip) [notes.txt](t3-context://v1/file/notes) ",
      );
      expect(empty.attachments).toEqual([image, pickedImage, video, notes]);

      const textKey = "environment-1:image-with-text-draft";
      setComposerDraftText(textKey, "Look at ");
      const insertion = captureComposerDraftInsertion(textKey, { start: 8, end: 8 });
      expect(appendComposerDraftAttachments(textKey, [image], { ...options, insertion })).toBe(0);
      expect(getComposerDraftSnapshot(textKey).text).toBe(
        "Look at ![photo.png](t3-context://v1/image/photo) ",
      );
    });
  });

  it("moves none of a question's images when the thread draft has no room for every chip", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const records = Array.from({ length: 199 }, (_, index) => ({
      version: 1 as const,
      kind: "terminal" as const,
      contextId: ComposerContextId.make(`terminal-${index}`),
      label: `Output ${index}`,
      terminalId: "main",
      terminalLabel: "Terminal",
      lineStart: 1,
      lineEnd: 1,
      text: "Build failed",
    }));
    const threadKey = "environment-1:full-context-thread";
    const thread = {
      text: records.map(formatComposerContextReference).join(" "),
      attachments: [],
      context: { version: 1 as const, records },
    };
    appAtomRegistry.set(composerDraftsAtom, { [threadKey]: thread });
    const images = ["shade", "tint"].map((id) => ({
      id,
      type: "image" as const,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: id.length,
      fileUri: `file:///${id}.png`,
      previewUri: `file:///${id}.png`,
    }));
    const questionKey = "environment-1:question-draft";
    appendComposerDraftAttachments(questionKey, images);

    expect(moveQuestionAttachmentsToThread(questionKey, threadKey)).toBe(false);
    expect(getComposerDraftSnapshot(threadKey)).toEqual(thread);
    expect(getComposerDraftSnapshot(questionKey).attachments).toEqual(images);
    await releaseUnusedComposerAttachmentFiles(images);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    setComposerDraftText(threadKey, "");
    expect(moveQuestionAttachmentsToThread(questionKey, threadKey)).toBe(true);
    expect(getComposerDraftSnapshot(threadKey).attachments).toEqual(images);
    expect(getComposerDraftSnapshot(questionKey).attachments).toEqual([]);
  });

  it.each(["attachment"])("releases a selected file when replaced by %s", async (kind) => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const cleanup = Promise.withResolvers<void>();
    composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
      cleanup.resolve();
      return undefined;
    });
    const key = "environment-1:replace-file";
    const files = Array.from({ length: 100 }, (_, index) => ({
      id: `file-${index}`,
      type: "file" as const,
      name: `notes-${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: 4,
      fileUri: `file:///notes-${index}.txt`,
    }));
    appendComposerDraftAttachments(key, files, { appendReference: true });
    const firstLink = "[notes-0.txt](t3-context://v1/file/file-0)";
    const insertion = captureComposerDraftInsertion(key, { start: 0, end: firstLink.length });
    expect(countComposerDraftAttachmentsAfterSelection(key, insertion)).toBe(99);
    expect(getComposerDraftAfterSelection(key, insertion).context?.records).toHaveLength(99);
    const replacement = { ...files[0]!, id: "replacement", fileUri: "file:///replacement.txt" };
    if (kind === "attachment") {
      expect(
        appendComposerDraftAttachments(key, [replacement], { appendReference: true, insertion }),
      ).toBe(0);
    } else if (kind === "imported context") {
      const record = {
        version: 1 as const,
        kind: "file" as const,
        contextId: ComposerContextId.make("replacement"),
        attachmentId: replacement.id,
        label: replacement.name,
        name: replacement.name,
        mimeType: replacement.mimeType,
        sizeBytes: replacement.sizeBytes,
      };
      expect(
        insertComposerDraftContext(
          key,
          {
            text: formatComposerContextReference(record),
            context: { version: 1, records: [record] },
            attachments: [replacement],
          },
          insertion,
        ),
      ).toBe(true);
      expect(getComposerDraftSnapshot(key).attachments).toHaveLength(100);
      expect(getComposerDraftSnapshot(key).context?.records).toContainEqual(record);
      expect(getComposerDraftSnapshot(key).text).toBe(
        `${formatComposerContextReference(record)}${insertion.text.slice(firstLink.length)}`,
      );
    } else {
      insertComposerDraftContext(
        key,
        { text: "replacement", context: { version: 1, records: [] } },
        insertion,
      );
    }
    const draft = getComposerDraftSnapshot(key);
    expect(draft.attachments.map((file) => file.id)).not.toContain("file-0");
    expect(draft.attachments.slice(0, 99)).toEqual(files.slice(1));
    expect(draft.context?.records.some((record) => record.contextId === "file-0")).toBe(false);
    await cleanup.promise;
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(files[0]!.fileUri);
  });

  it("inserts context at the saved caret and retains its payload through persistence and restore", () => {
    const draftKey = "context-environment:context-thread";
    const record = {
      version: 1 as const,
      kind: "terminal" as const,
      contextId: ComposerContextId.make("context-terminal"),
      label: "Build output",
      terminalId: "main",
      terminalLabel: "Terminal",
      lineStart: 1,
      lineEnd: 1,
      text: "Build failed",
    };
    const reference = "[Build output](t3-context://v1/terminal/context-terminal)";
    setComposerDraftText(draftKey, "Fix this next");
    rememberComposerDraftSelection(draftKey, "Fix this next", { start: 4, end: 8 });
    insertComposerDraftContext(draftKey, {
      text: reference,
      context: { version: 1, records: [record] },
    });
    const draft = getComposerDraftSnapshot(draftKey);
    expect(draft.text).toBe(`Fix ${reference} next`);
    const decoded = decodePersistedComposerState(
      JSON.parse(JSON.stringify({ schemaVersion: 1, drafts: { [draftKey]: draft } })),
    ).drafts[draftKey];
    expect(decoded?.context?.records).toEqual([record]);
    const restored = mergeComposerDraftContentState(
      { [draftKey]: { text: "Additional work", attachments: [] } },
      draftKey,
      decoded!,
    );
    expect(restored[draftKey]?.text).toContain(reference);
    expect(restored[draftKey]?.context?.records).toEqual([record]);
    expect(clearComposerDraftContentState(restored, draftKey)[draftKey]?.context).toBeUndefined();
    setComposerDraftText(draftKey, "Fix next");
    expect(getComposerDraftSnapshot(draftKey).context).toBeUndefined();
  });

  it("keeps one photo when its cut chip is pasted back into the draft", () => {
    const key = "environment-1:cut-photo";
    const photo = {
      type: "image" as const,
      id: "photo",
      name: "harbor-chart.png",
      mimeType: "image/png",
      sizeBytes: 38_000,
      fileUri: "file:///documents/t3-composer-attachments/photo.png",
      previewUri: "file:///documents/t3-composer-attachments/photo.png",
    };
    setComposerDraftText(key, "Main five ");
    appendComposerDraftAttachments(key, [photo], { appendReference: true });
    const [chip] = getComposerDraftSnapshot(key).context!.records;
    // Cutting the chip leaves the photo in the strip.
    setComposerDraftText(key, "Main five ");
    expect(getComposerDraftSnapshot(key).attachments).toEqual([photo]);

    // The copied chip names the draft's photo, so the paste reuses it instead of importing a copy.
    const environmentId = EnvironmentId.make("environment-1");
    const cut = cutComposerDraftImageIds(getComposerDraftSnapshot(key), environmentId);
    expect([...cut]).toEqual([["photo", "photo"]]);
    const record = { ...chip!, contextId: ComposerContextId.make("pasted") };
    insertComposerDraftContext(key, {
      text: formatComposerContextReference(record),
      context: { version: 1, records: [record] },
    });

    expect(getComposerDraftSnapshot(key).attachments).toEqual([photo]);
    expect(getComposerDraftSnapshot(key).context?.records).toEqual([record]);
    // A pasted chip that names this photo by its uploaded id reuses it too.
    expect(
      cutComposerDraftImageIds(
        {
          ...getComposerDraftSnapshot(key),
          context: undefined,
          attachments: [
            { ...photo, uploadedAttachmentId: "server-photo", uploadEnvironmentId: environmentId },
          ],
        },
        environmentId,
      ).get("server-photo"),
    ).toBe("photo");
    // A photo still referenced by a chip is never reused.
    expect(cutComposerDraftImageIds(getComposerDraftSnapshot(key), environmentId).size).toBe(0);
  });

  it("drops duplicate attachments, releases their files, and keeps them on restore", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const cleanup = Promise.withResolvers<void>();
    composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
      cleanup.resolve();
    });
    const makeVideo = (id: string) => ({
      id,
      type: "file" as const,
      name: "clip.mov",
      mimeType: "video/quicktime",
      sizeBytes: 42,
      fileUri: `file:///documents/t3-composer-attachments/${id}.mov`,
    });
    const draftKey = "new-task:environment-1:project-duplicates";
    appAtomRegistry.set(composerDraftsAtom, {
      [draftKey]: { text: "", attachments: [makeVideo("held")] },
    });

    expect(
      appendComposerDraftAttachments(draftKey, [makeVideo("again"), makeVideo("again-2")]),
    ).toBe(0);
    expect(appAtomRegistry.get(composerDraftsAtom)[draftKey]?.attachments).toEqual([
      makeVideo("held"),
    ]);
    await cleanup.promise;
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(makeVideo("again").fileUri);

    appendComposerDraftAttachments(draftKey, [makeVideo("restored")], { restore: true });
    expect(appAtomRegistry.get(composerDraftsAtom)[draftKey]?.attachments).toHaveLength(2);

    // Every native paste is named pasted-image.png, so only the bytes tell two pastes apart.
    const makePaste = (id: string, base64: string) => ({
      id,
      type: "image" as const,
      name: "pasted-image.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: `data:image/png;base64,${base64}`,
      previewUri: `data:image/png;base64,${base64}`,
    });
    const pasteKey = "new-task:environment-1:project-pastes";
    appendComposerDraftAttachments(pasteKey, [makePaste("red", "AQID")]);
    appendComposerDraftAttachments(pasteKey, [
      makePaste("blue", "BAUG"),
      makePaste("red-2", "AQID"),
    ]);
    expect(
      appAtomRegistry.get(composerDraftsAtom)[pasteKey]?.attachments.map(({ id }) => id),
    ).toEqual(["red", "blue"]);

    // Each paste is stored under a new file name, so only the content digest catches a repeat.
    const makeStoredPaste = (id: string, contentDigest?: string) => ({
      id,
      type: "image" as const,
      name: "pasted-image.png",
      mimeType: "image/png",
      sizeBytes: 3,
      fileUri: `file:///documents/t3-composer-attachments/${id}-pasted-image.png`,
      previewUri: `file:///documents/t3-composer-attachments/${id}-pasted-image.png`,
      ...(contentDigest === undefined ? {} : { contentDigest }),
    });
    const storedKey = "new-task:environment-1:project-stored-pastes";
    appendComposerDraftAttachments(storedKey, [makeStoredPaste("red", "digest-red")]);
    const repeatCleanup = Promise.withResolvers<void>();
    onTestFinished(() => {
      composerAttachmentCleanupMocks.remove.mockImplementation(async () => undefined);
    });
    composerAttachmentCleanupMocks.remove.mockImplementation(async (uri) => {
      if (uri === makeStoredPaste("red-2").fileUri) repeatCleanup.resolve();
      return undefined;
    });
    appendComposerDraftAttachments(storedKey, [
      makeStoredPaste("green", "digest-green"),
      makeStoredPaste("red-2", "digest-red"),
      makeStoredPaste("legacy"),
    ]);
    expect(
      appAtomRegistry.get(composerDraftsAtom)[storedKey]?.attachments.map(({ id }) => id),
    ).toEqual(["red", "green", "legacy"]);
    await repeatCleanup.promise;
  });

  it("keeps shared attachment files until every draft releases them", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const file = {
      id: "file-1",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/report.pdf",
    };
    appAtomRegistry.set(composerDraftsAtom, {
      source: { text: "First draft", attachments: [file] },
      copied: { text: "Second draft", attachments: [file] },
    });

    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(composerDraftsAtom, {
      copied: { text: "Second draft", attachments: [file] },
    });
    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(composerDraftsAtom, {});
    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
  });

  it("retains a referenced file-backed image and releases it once unreferenced", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const image = {
      id: "image-1",
      type: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
      fileUri: "file:///documents/t3-composer-attachments/photo.png",
      previewUri: "file:///documents/t3-composer-attachments/photo.png",
    };
    appAtomRegistry.set(composerDraftsAtom, {
      "environment-1:thread-1": { text: "look at this", attachments: [image] },
    });

    await releaseUnusedComposerAttachmentFiles([image]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(composerDraftsAtom, {});
    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
      "environment-1:thread-1": [
        {
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
          messageId: MessageId.make("queued-image"),
          commandId: CommandId.make("command-image"),
          text: "look at this",
          attachments: [image],
          createdAt: "2026-08-31T12:00:00.000Z",
        },
      ],
    });
    await releaseUnusedComposerAttachmentFiles([image]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
    await releaseUnusedComposerAttachmentFiles([image]);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledExactlyOnceWith(image.fileUri);
  });

  it("retains offline image bytes and newer edits when an early upload finishes", async () => {
    const key = "environment-1:thread-1";
    const image = {
      id: "photo",
      type: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,YWJj",
      previewUri: "file:///photo.png",
    };
    const second = { ...image, id: "second", name: "second.png" };
    const uploaded = {
      ...image,
      uploadedAttachmentId: "pending-photo",
      uploadEnvironmentId: EnvironmentId.make("environment-1"),
    };
    composerDraftFileMocks.setDocument({ schemaVersion: 1, drafts: {} });
    appendComposerDraftAttachments(key, [image]);
    setComposerDraftText(key, "Edited while uploading");
    appendComposerDraftAttachments(key, [second]);
    expect(setComposerDraftAttachmentUpload(key, uploaded)).toBe(true);
    await flushComposerDrafts();

    appAtomRegistry.set(composerDraftsAtom, {});
    resetComposerDraftsLoadState();
    await waitForComposerDraftsLoaded();
    expect(getComposerDraftSnapshot(key)).toMatchObject({
      text: "Edited while uploading",
      attachments: [uploaded, second],
    });
    expect(setComposerDraftAttachmentUpload(key, { ...uploaded, id: "removed-photo" })).toBe(false);
    expect(getComposerDraftSnapshot(key).attachments).toHaveLength(2);
  });

  it.each(["file", "image"] as const)(
    "keeps signed-out %s attachments through cleanup and restart, and restores only the owning account",
    async (type) => {
      const load = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
      onTestFinished(() => load.mockRestore());
      await waitForComposerDraftsLoaded();
      const environmentId = EnvironmentId.make("cloud-environment");
      const key = `${environmentId}:thread-1`;
      const name = type === "image" ? "notes.png" : "notes.pdf";
      const metadata = {
        id: "local-notes",
        name,
        mimeType: type === "image" ? "image/png" : "application/pdf",
        sizeBytes: 42,
        fileUri: `file:///documents/t3-composer-attachments/${name}`,
        uploadEnvironmentId: environmentId,
        uploadedAttachmentId: "pending-notes",
      };
      const file =
        type === "image"
          ? { ...metadata, type, previewUri: metadata.fileUri }
          : { ...metadata, type };
      const queued = {
        environmentId,
        threadId: ThreadId.make("thread-2"),
        messageId: MessageId.make("queued-1"),
        commandId: CommandId.make("command-1"),
        text: "Send later",
        attachments: [file],
        createdAt: "2026-08-31T12:00:00.000Z",
      };
      appAtomRegistry.set(composerDraftsAtom, {
        [key]: { text: "Unsent notes", attachments: [file] },
        "direct-environment:thread-1": DRAFT,
        "pending-task:queued-1": { text: "Edited queued task", attachments: [file] },
      });
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, { queued: [queued] });
      await archiveCloudComposerDrafts("account-a", new Set([environmentId]), [
        environmentId,
        EnvironmentId.make("direct-environment"),
      ]);
      expect(appAtomRegistry.get(composerDraftsAtom)).toEqual({
        "direct-environment:thread-1": DRAFT,
      });

      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
      await clearComposerDraftsEnvironment(environmentId);
      await releaseUnusedComposerAttachmentFiles([file]);
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
      expect(composerAttachmentCleanupMocks.releaseUploads).not.toHaveBeenCalled();

      appAtomRegistry.set(composerDraftsAtom, {});
      appAtomRegistry.set(composerCloudDraftsAtom, { accountId: null, signedOut: {} });
      resetComposerDraftsLoadState();
      await waitForComposerDraftsLoaded();
      await restoreCloudComposerDrafts("account-b");
      expect(getComposerDraftSnapshot(key).attachments).toEqual([]);
      expect(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).toEqual({});
      const enqueue = vi.spyOn(threadOutboxManager, "enqueue").mockResolvedValue();
      onTestFinished(() => enqueue.mockRestore());
      await restoreCloudComposerDrafts("account-a");
      expect(getComposerDraftSnapshot(key)).toEqual(
        type === "image"
          ? { text: "Unsent notes", attachments: [file] }
          : {
              text: "Unsent notes [notes.pdf](t3-context://v1/file/local-notes) ",
              attachments: [file],
              context: {
                version: 1,
                records: [
                  {
                    version: 1,
                    contextId: file.id,
                    kind: "file",
                    label: file.name,
                    attachmentId: file.id,
                    name: file.name,
                    mimeType: file.mimeType,
                    sizeBytes: file.sizeBytes,
                  },
                ],
              },
            },
      );
      expect(getComposerDraftSnapshot("pending-task:queued-1").text).toBe(
        type === "image"
          ? "Edited queued task"
          : "Edited queued task [notes.pdf](t3-context://v1/file/local-notes) ",
      );
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(queued);
      expect(appAtomRegistry.get(composerCloudDraftsAtom).signedOut).toEqual({});
      const persisted = decodePersistedComposerState(
        JSON.parse(composerDraftFileMocks.getDocument()),
      );
      expect(persisted.drafts[key]?.attachments).toEqual([file]);
      expect(persisted.cloudDrafts.accountId).toBe("account-a");
    },
  );

  it("removes an unreferenced local file and its pending upload", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const environmentId = EnvironmentId.make("environment-1");
    const file = {
      id: "file-discarded",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/discarded.pdf",
      uploadedAttachmentId: "pending-discarded",
      uploadEnvironmentId: environmentId,
    };

    await releaseUnusedComposerAttachmentFiles([file]);

    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
    expect(composerAttachmentCleanupMocks.releaseUploads).toHaveBeenCalledWith(environmentId, [
      "pending-discarded",
    ]);
  });

  it("loads persisted outbox messages before deciding an attachment file is unused", async () => {
    const file = {
      id: "file-persisted",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/report.pdf",
    };
    const load = vi.spyOn(threadOutboxManager, "load").mockImplementation(async () => {
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
        "environment-1:thread-1": [
          {
            environmentId: EnvironmentId.make("environment-1"),
            threadId: ThreadId.make("thread-1"),
            messageId: MessageId.make("message-persisted"),
            commandId: CommandId.make("command-persisted"),
            text: "Review the report",
            attachments: [file],
            createdAt: "2026-08-24T12:00:00.000Z",
          },
        ],
      });
      return true;
    });

    try {
      await releaseUnusedComposerAttachmentFiles([file]);

      expect(load).toHaveBeenCalledOnce();
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });

  it("keeps a file until its incoming share is consumed", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const file = {
      id: "file-incoming",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/incoming.pdf",
    };
    incomingShareStorageMocks.load
      .mockResolvedValueOnce([
        {
          schemaVersion: 1,
          id: "share-1",
          createdAt: "2026-08-28T12:00:00.000Z",
          text: "Review this file",
          attachments: [file],
          warnings: [],
        },
      ])
      .mockResolvedValueOnce([]);

    await releaseUnusedComposerAttachmentFiles([file]);

    expect(incomingShareStorageMocks.load).toHaveBeenLastCalledWith({ strict: true });
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    await releaseUnusedComposerAttachmentFiles([file]);

    expect(incomingShareStorageMocks.load).toHaveBeenCalledTimes(2);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
  });

  it.each(["draft"] as const)(
    "preserves relocated files still referenced by a persisted %s",
    async (owner) => {
      const fileName = "33333333-3333-4333-8333-333333333333-report.pdf";
      const oldFile = {
        id: "file-relocated",
        type: "file" as const,
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42,
        fileUri: `file:///private/var/mobile/Containers/Data/Application/11111111-1111-4111-8111-111111111111/Documents/t3-composer-attachments/${fileName}`,
      };
      const currentFile = {
        ...oldFile,
        fileUri: `file:///var/mobile/Containers/Data/Application/22222222-2222-4222-8222-222222222222/Documents/t3-composer-attachments/${fileName}`,
      };
      const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
      onTestFinished(() => outboxLoad.mockRestore());
      if (owner === "draft") {
        composerDraftFileMocks.setDocument({
          schemaVersion: 1,
          drafts: { "environment-1:thread-1": { text: "Saved draft", attachments: [oldFile] } },
        });
        resetComposerDraftsLoadState();
      } else if (owner === "outbox") {
        outboxLoad.mockImplementation(async () => {
          appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
            "environment-1:thread-1": [
              {
                environmentId: EnvironmentId.make("environment-1"),
                threadId: ThreadId.make("thread-1"),
                messageId: MessageId.make("message-relocated"),
                commandId: CommandId.make("command-relocated"),
                text: "Queued draft",
                attachments: [oldFile],
                createdAt: "2026-08-28T12:00:00.000Z",
              },
            ],
          });
          return true;
        });
      } else {
        incomingShareStorageMocks.load.mockResolvedValue([
          {
            schemaVersion: 1,
            id: "share-relocated",
            createdAt: "2026-08-28T12:00:00.000Z",
            text: "Incoming file",
            attachments: [oldFile],
            warnings: [],
          },
        ]);
      }

      await releaseUnusedComposerAttachmentFiles([currentFile]);

      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

      appAtomRegistry.set(composerDraftsAtom, {});
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
      outboxLoad.mockResolvedValue(true);
      incomingShareStorageMocks.load.mockResolvedValue([]);
      await releaseUnusedComposerAttachmentFiles([currentFile]);

      expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(currentFile.fileUri);
    },
  );

  it("migrates project-keyed new-task drafts to id keys with the project stamped in", () => {
    const now = "2026-09-05T12:00:00.000Z";
    const [key, draft] = migrateLegacyNewTaskDraft(
      "new-task:environment-1:project-1",
      { text: "keep me", attachments: [] },
      now,
    );

    expect(key).toMatch(/^new-task:[0-9a-z-]+$/);
    expect(draft).toEqual({
      text: "keep me",
      attachments: [],
      project: {
        environmentId: EnvironmentId.make("environment-1"),
        projectId: ProjectId.make("project-1"),
        createdAt: now,
      },
    });

    const stamped: ComposerDraft = {
      text: "x",
      attachments: [],
      project: {
        environmentId: EnvironmentId.make("environment-1"),
        projectId: ProjectId.make("project-1"),
        createdAt: now,
      },
    };
    expect(migrateLegacyNewTaskDraft("new-task:some-id", stamped, now)).toEqual([
      "new-task:some-id",
      stamped,
    ]);
    expect(migrateLegacyNewTaskDraft("environment-1:thread-1", DRAFT, now)).toEqual([
      "environment-1:thread-1",
      DRAFT,
    ]);
    expect(migrateLegacyNewTaskDraft("pending-task:message-1", DRAFT, now)).toEqual([
      "pending-task:message-1",
      DRAFT,
    ]);
  });

  it("keeps a freshly minted new-task draft bound until content arrives, then lists it per project", () => {
    const project = {
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    };
    const first = createNewTaskDraft(project);
    const second = createNewTaskDraft(project);
    expect(first).not.toBe(second);

    expect(appAtomRegistry.get(composerDraftsAtom)[first]?.project).toMatchObject(project);

    setComposerDraftText(first, "first idea");
    setComposerDraftText(second, "second idea");
    expect(findNewTaskDraftKeys(appAtomRegistry.get(composerDraftsAtom), project)).toEqual(
      expect.arrayContaining([first, second]),
    );

    clearComposerDraftContent(first, { clearModelSelection: true, clearWorkspaceSelection: true });
    expect(appAtomRegistry.get(composerDraftsAtom)[first]).toBeUndefined();
    expect(getComposerDraftSnapshot(second).text).toBe("second idea");
  });

  it("retargets a new-task draft to another project, keeping only a pull request workspace", () => {
    const from = {
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    };
    const to = {
      environmentId: EnvironmentId.make("environment-2"),
      projectId: ProjectId.make("project-2"),
    };
    const key = createNewTaskDraft(from);
    setComposerDraftText(key, "moving house");
    appAtomRegistry.set(composerDraftsAtom, {
      ...appAtomRegistry.get(composerDraftsAtom),
      [key]: {
        ...getComposerDraftSnapshot(key),
        runtimeMode: "approval-required",
        workspaceSelection: { mode: "worktree", branch: "feature/a", worktreePath: null },
      },
    });
    const createdAt = getComposerDraftSnapshot(key).project?.createdAt;

    retargetNewTaskDraft(key, to, { keepPullRequestWorkspace: true });

    const moved = getComposerDraftSnapshot(key);
    expect(moved.text).toBe("moving house");
    expect(moved.runtimeMode).toBe("approval-required");

    expect(moved.workspaceSelection).toBeUndefined();
    expect(moved.project).toEqual({ ...to, createdAt });
    expect(findNewTaskDraftKeys(appAtomRegistry.get(composerDraftsAtom), from)).toEqual([]);
    expect(findNewTaskDraftKeys(appAtomRegistry.get(composerDraftsAtom), to)).toEqual([key]);

    const pullRequestSelection = {
      mode: "worktree" as const,
      branch: "feature/pr-head",
      worktreePath: "/old-machine/worktrees/pr-42",
      startFromOrigin: false,
      pullRequestReference: "https://github.com/acme/repo/pull/42",
    };
    updateComposerDraftSettings(key, { workspaceSelection: pullRequestSelection });
    retargetNewTaskDraft(key, from, { keepPullRequestWorkspace: true });
    expect(getComposerDraftSnapshot(key).workspaceSelection).toEqual({
      ...pullRequestSelection,
      worktreePath: null,
    });
    retargetNewTaskDraft(key, to);
    expect(getComposerDraftSnapshot(key).workspaceSelection).toBeUndefined();
  });

  it("keeps a new worktree's base when a new-task draft switches machine", () => {
    const from = {
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    };
    const to = {
      environmentId: EnvironmentId.make("environment-2"),
      projectId: ProjectId.make("project-1"),
    };
    const key = createNewTaskDraft(from);
    updateComposerDraftSettings(key, {
      workspaceSelection: {
        mode: "worktree",
        branch: "origin/release/next",
        worktreePath: null,
        startFromOrigin: true,
        repositories: ["/old-machine/repo"],
      },
    });

    retargetNewTaskDraft(key, to, { keepWorktreeBase: true });

    expect(getComposerDraftSnapshot(key).workspaceSelection).toEqual({
      mode: "worktree",
      branch: "origin/release/next",
      worktreePath: null,
      startFromOrigin: true,
    });
  });

  it("flush waits for pending hydration instead of clobbering disk", async () => {
    vi.useFakeTimers();
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: {
        "environment-1:thread-1": DRAFT,
      },
      stickyModelSelection: {
        instanceId: "codex",
        model: "gpt-5.6-sol",
      },
    });
    composerDraftFileMocks.blockRead();
    composerDraftFileMocks.resetWrites();

    ensureComposerDraftsLoaded();
    await Promise.resolve();

    setComposerDraftText("new-task:environment-1:project-1", "New prompt");

    const flush = flushComposerDrafts();
    await vi.advanceTimersByTimeAsync(200);

    expect(composerDraftFileMocks.getWrites()).toHaveLength(0);

    composerDraftFileMocks.releaseRead();
    await flush;

    const written = JSON.parse(composerDraftFileMocks.getDocument());
    expect(written.drafts["environment-1:thread-1"]).toEqual(DRAFT);
    expect(written.drafts["new-task:environment-1:project-1"]).toEqual({
      text: "New prompt",
      attachments: [],
    });
    expect(written.stickyModelSelection).toEqual({
      instanceId: "codex",
      model: "gpt-5.6-sol",
    });
  });

  it.each(["read", "decode"] as const)(
    "preserves saved drafts and attachment files when the draft %s fails",
    async (failure) => {
      vi.useFakeTimers();
      const file = {
        id: "saved-file",
        type: "file" as const,
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42,
        fileUri: "file:///documents/t3-composer-attachments/report.pdf",
      };
      composerDraftFileMocks.setDocument({
        schemaVersion: failure === "decode" ? 999 : 1,
        drafts: { "environment-1:saved": { text: "Saved draft", attachments: [file] } },
      });
      const original = composerDraftFileMocks.getDocument();
      if (failure === "read") {
        composerDraftFileMocks.setReadError(new Error("storage unavailable"));
      }

      await expect(releaseUnusedComposerAttachmentFiles([file])).rejects.toMatchObject({
        operation: failure,
      });
      setComposerDraftText("environment-1:new", "Keep my new edits too");
      await expect(flushComposerDrafts()).rejects.toMatchObject({ operation: failure });

      expect(composerDraftFileMocks.getDocument()).toBe(original);
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
    },
  );

  it("clears sent content without clearing the selected model or workspace", () => {
    const draftKey = "environment-1:thread-1";
    const draft: ComposerDraft = {
      text: "send this",
      attachments: [],
      importedShareIds: ["share-1"],
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      },
      workspaceSelection: {
        mode: "worktree",
        branch: "main",
        worktreePath: null,
      },
    };

    expect(clearComposerDraftContentState({ [draftKey]: draft }, draftKey)).toEqual({
      [draftKey]: {
        modelSelection: draft.modelSelection,
        workspaceSelection: draft.workspaceSelection,
        text: "",
        attachments: [],
      },
    });
  });

  it("drops another environment's upload stamp when a draft moves across machines", () => {
    const uploadedElsewhere: DraftComposerAttachment = {
      id: "image-1",
      type: "image",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 1,
      previewUri: "file:///drafts/screen.png",
      fileUri: "file:///drafts/screen.png",
      uploadedAttachmentId: "upload-1",
      uploadEnvironmentId: EnvironmentId.make("environment-1"),
    };
    const uploadedOnTarget: DraftComposerAttachment = {
      ...uploadedElsewhere,
      id: "image-2",
      uploadedAttachmentId: "upload-2",
      uploadEnvironmentId: EnvironmentId.make("environment-2"),
    };
    const key = createNewTaskDraft({
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    });
    appAtomRegistry.set(composerDraftsAtom, {
      ...appAtomRegistry.get(composerDraftsAtom),
      [key]: {
        ...getComposerDraftSnapshot(key),
        text: "Ship it",
        attachments: [uploadedElsewhere, uploadedOnTarget],
      },
    });

    retargetNewTaskDraft(key, {
      environmentId: EnvironmentId.make("environment-2"),
      projectId: ProjectId.make("project-2"),
    });

    expect(getComposerDraftSnapshot(key).attachments).toEqual([
      {
        id: "image-1",
        type: "image",
        name: "screen.png",
        mimeType: "image/png",
        sizeBytes: 1,
        previewUri: "file:///drafts/screen.png",
        fileUri: "file:///drafts/screen.png",
      },
      uploadedOnTarget,
    ]);
  });

  it("merges shared content into a project draft without duplicating retries", () => {
    const draftKey = "new-task:environment-1:project-1";
    const sharedAttachment = {
      id: "share-1-image-0",
      type: "image" as const,
      name: "Screenshot.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,YWJj",
      previewUri: "data:image/png;base64,YWJj",
    };
    const existing: Record<string, ComposerDraft> = {
      [draftKey]: { text: "Existing context", attachments: [] },
    };
    const content = {
      text: "Shared note",
      attachments: [sharedAttachment],
      sourceShareId: "share-1",
    };

    const merged = mergeComposerDraftContentState(existing, draftKey, content);
    expect(merged[draftKey]).toMatchObject({
      text: "Existing context\n\nShared note",
      attachments: [sharedAttachment],
      importedShareIds: ["share-1"],
    });
    expect(mergeComposerDraftContentState(merged, draftKey, content)).toBe(merged);

    const edited = {
      ...merged,
      [draftKey]: { ...merged[draftKey]!, text: "User edited the imported context" },
    };
    expect(mergeComposerDraftContentState(edited, draftKey, content)).toBe(edited);
  });

  it("lets a shared file through the send check", async () => {
    const { attachments } = await buildIncomingShareDraft({
      id: "share-1",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [
        {
          shareType: "file",
          value: "file:///shared/report.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          originalName: "report.xlsx",
        },
      ],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => "",
        readSize: async () => 42,
        removeOwnedFile: async () => {},
      },
    });
    const draftKey = "new-task:environment-1:project-1";

    const merged = mergeComposerDraftContentState({}, draftKey, {
      text: "",
      attachments,
      sourceShareId: "share-1",
    })[draftKey]!;

    expect(merged.context?.records).toHaveLength(1);
    expect(composerContextSendBlockReason(merged.context)).toBeNull();
  });

  it("removes only drafts owned by the selected environment", () => {
    const environmentId = EnvironmentId.make("environment-cloud");
    const retainedEnvironmentId = EnvironmentId.make("environment-local");

    const cloudDraft: ComposerDraft = {
      ...DRAFT,
      project: {
        environmentId,
        projectId: ProjectId.make("project-cloud"),
        createdAt: "2026-09-05T00:00:00.000Z",
      },
    };
    const localDraft: ComposerDraft = {
      ...DRAFT,
      project: {
        environmentId: retainedEnvironmentId,
        projectId: ProjectId.make("project-local"),
        createdAt: "2026-09-05T00:00:00.000Z",
      },
    };

    expect(
      removeComposerDraftsForEnvironment(
        {
          [`${environmentId}:thread-cloud`]: DRAFT,
          "new-task:cloud-draft": cloudDraft,
          [`${retainedEnvironmentId}:thread-local`]: DRAFT,
          "new-task:local-draft": localDraft,
        },
        environmentId,
      ),
    ).toEqual({
      [`${retainedEnvironmentId}:thread-local`]: DRAFT,
      "new-task:local-draft": localDraft,
    });
  });

  it("lands a still-debounced draft write when flushed", async () => {
    const draftKey = "environment-1:thread-1";
    setComposerDraftText(draftKey, "typed right before the restart");

    await flushComposerDrafts();

    expect(JSON.parse(composerDraftFileMocks.getDocument())).toMatchObject({
      drafts: { [draftKey]: { text: "typed right before the restart" } },
    });
  });

  it("restores the pre-merge snapshot when the draft is untouched since the merge", () => {
    const draftKey = "environment-1:thread-1";
    const snapshot: ComposerDraft = { text: "typed before", attachments: [] };
    const merged: ComposerDraft = {
      text: "typed before\n\nqueued text",
      attachments: [],
      runtimeMode: "approval-required",
    };

    expect(undoComposerDraftMergeState({ [draftKey]: merged }, draftKey, snapshot, merged)).toEqual(
      { [draftKey]: snapshot },
    );
    expect(
      undoComposerDraftMergeState(
        { [draftKey]: merged },
        draftKey,
        { text: "", attachments: [] },
        merged,
      ),
    ).toEqual({});
  });

  it("takes out only what the merge inserted when the user edited during it", () => {
    const draftKey = "environment-1:thread-1";
    const keptAttachment = {
      id: "kept",
      type: "file" as const,
      name: "kept.pdf",
      mimeType: "application/pdf",
      sizeBytes: 1,
      fileUri: "file:///documents/t3-composer-attachments/kept.pdf",
    };
    const insertedAttachment = {
      id: "inserted",
      type: "file" as const,
      name: "inserted.pdf",
      mimeType: "application/pdf",
      sizeBytes: 1,
      fileUri: "file:///documents/t3-composer-attachments/inserted.pdf",
    };
    const userAttachment = { ...keptAttachment, id: "user-added" };
    const snapshot: ComposerDraft = { text: "typed before", attachments: [keptAttachment] };
    const merged: ComposerDraft = {
      text: "typed before\n\nqueued text",
      attachments: [keptAttachment, insertedAttachment],
    };

    const edited: ComposerDraft = {
      text: "typed EDITED before\n\nqueued text",
      attachments: [keptAttachment, insertedAttachment, userAttachment],
    };

    expect(undoComposerDraftMergeState({ [draftKey]: edited }, draftKey, snapshot, merged)).toEqual(
      {
        [draftKey]: {
          text: "typed EDITED before",
          attachments: [keptAttachment, userAttachment],
        },
      },
    );

    const rewritten: ComposerDraft = {
      text: "totally rewritten",
      attachments: [insertedAttachment],
    };
    expect(
      undoComposerDraftMergeState({ [draftKey]: rewritten }, draftKey, snapshot, merged),
    ).toEqual({
      [draftKey]: { text: "totally rewritten", attachments: [] },
    });
  });

  it("hydrates persisted drafts before a cold-start sweep deletes their files", async () => {
    const file = {
      id: "file-cold-start",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/report.pdf",
    };
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: {
        "environment-1:thread-1": { text: "Persisted draft", attachments: [file] },
      },
    });
    vi.resetModules();
    const fresh = await import("./use-composer-drafts");
    const freshRegistry = (await import("./atom-registry")).appAtomRegistry;

    await fresh.releaseUnusedComposerAttachmentFiles([file]);

    expect(freshRegistry.get(fresh.composerDraftsAtom)).toEqual({
      "environment-1:thread-1": {
        text: "Persisted draft [report.pdf](t3-context://v1/file/file-cold-start) ",
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: file.id,
              kind: "file",
              label: file.name,
              attachmentId: file.id,
              name: file.name,
              mimeType: file.mimeType,
              sizeBytes: file.sizeBytes,
            },
          ],
        },
      },
    });
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
  });
});

describe("putting a held approval message back", () => {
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
  const key = "env:thread";
  type Drafts = Record<string, ComposerDraft>;
  let copies = 0;
  const contentFor = (drafts: Drafts, message: RestorableHeldMessage) => {
    copies += 1;
    const id = `copy-${copies}`;
    return heldMessageDraftContent(
      message,
      message.attachments.map(() => ({ ...file, id, type: "file", fileUri: `file:///${id}.txt` })),
      drafts[key] ?? { text: "", attachments: [] },
      () => `chip-${id}`,
    );
  };
  const restore = (drafts: Drafts, message: RestorableHeldMessage): Drafts => {
    const content = contentFor(drafts, message);
    return content === null ? drafts : mergeComposerDraftContentState(drafts, key, content);
  };

  it("adds it once, and again once the draft is cleared", () => {
    const message = withFile("a", "held-notes");
    const typed: Drafts = { [key]: { text: "Typed since", attachments: [] } };
    const once = restore(typed, message);
    expect(once[key]!.text).toMatch(/^Typed since\n\nRead \[notes\.txt\]\(\S+\) first$/);
    expect(once[key]!.attachments).toHaveLength(1);
    expect(restore(once, message)).toBe(once);

    const cleared = clearComposerDraftContentState(once, key);
    expect(restore(cleared, message)[key]).toMatchObject({
      text: expect.stringMatching(/^Read /),
      attachments: [{ name: "notes.txt" }],
    });
    // Clearing the text alone can leave the file, which the new chip then names.
    const textCleared = { [key]: { ...once[key]!, text: "", context: undefined } } as Drafts;
    const again = restore(textCleared, message)[key]!;
    expect(again.attachments).toEqual(once[key]!.attachments);
    expect(again.context?.records).toMatchObject([{ attachmentId: again.attachments[0]!.id }]);
  });

  it("adds it once when two restores choose their content before either is merged", () => {
    const message = withFile("a", "held-notes");
    const first = contentFor({}, message)!;
    const second = contentFor({}, message)!;
    const once = mergeComposerDraftContentState({}, key, first);
    expect(mergeComposerDraftContentState(once, key, second)).toBe(once);
  });

  it("remembers it with the saved draft", () => {
    const drafts = restore({}, withFile("a", "held-notes"));
    const saved = decodePersistedComposerState(
      JSON.parse(JSON.stringify({ schemaVersion: 1, drafts })),
    );
    expect(saved.drafts[key]?.restoredMessages).toEqual(drafts[key]!.restoredMessages);
    expect(restore(saved.drafts, withFile("a", "held-notes"))).toBe(saved.drafts);
  });

  it("puts back every message that only looks like what the draft holds", () => {
    for (const [text, typed] of [
      ["yes", "yes, but wait until Friday"],
      ["1", "use version 1.5"],
      ["delete the branch", "Do not delete the branch"],
      ["continue", "continue"],
    ] as const)
      expect(restore({ [key]: { text: typed, attachments: [] } }, held("a", text))[key]!.text).toBe(
        `${typed}\n\n${text}`,
      );

    const files = restore(restore({}, withFile("a", "first")), withFile("b", "second"))[key]!;
    expect(new Set(files.attachments.map(({ id }) => id)).size).toBe(2);
    expect(files.text.split("Read").length - 1).toBe(2);

    const comments = (["Rename this", "Delete this instead"] as const).reduce<Drafts>(
      (drafts, text, index) => {
        const record = commentRecord(String(index), text);
        return restore(drafts, held(text, formatComposerContextReference(record), [record]));
      },
      {},
    )[key]!;
    expect(comments.context?.records).toMatchObject([
      { text: "Rename this" },
      { text: "Delete this instead" },
    ]);
  });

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

  it("forgets it when the draft is cleared, and never saves words that were deleted", async () => {
    const settings: ComposerDraft = { text: "", attachments: [], runtimeMode: "full-access" };
    const once = restore({ [key]: settings }, held("a", "Rotate the key"));
    expect(once[key]?.restoredMessages).toHaveLength(1);
    expect(clearComposerDraftContentState(once, key)[key]).toEqual(settings);

    appAtomRegistry.set(composerDraftsAtom, once);
    setComposerDraftText(key, "Rotate the key\n\nTyped after");
    expect(getComposerDraftSnapshot(key).restoredMessages).toHaveLength(1);
    await flushComposerDrafts();
    expect(composerDraftFileMocks.getDocument()).toContain("Rotate the key");
    setComposerDraftText(key, "Never mind");
    await flushComposerDrafts();
    expect(composerDraftFileMocks.getDocument()).toContain("Never mind");
    expect(composerDraftFileMocks.getDocument()).not.toContain("Rotate the key");
  });

  it("recognises its text after an edit is undone", () => {
    const message = held("a", "Rotate the key");
    appAtomRegistry.set(composerDraftsAtom, restore({}, message));
    for (const edited of ["Rotate the key!", "Rotate the", ""]) {
      setComposerDraftText(key, edited);
      setComposerDraftText(key, "Rotate the key");
      const drafts = appAtomRegistry.get(composerDraftsAtom);
      expect(restore(drafts, message)).toBe(drafts);
    }
  });

  it("keeps the project knowledge of each message", () => {
    const withKnowledge = (id: string) =>
      held(id, `Use ${formatComposerContextReference(knowledgeRecord(id))}`, [knowledgeRecord(id)]);
    const both = restore(restore({}, withKnowledge("one")), withKnowledge("two"))[key]!;
    expect(both.context?.records.map(({ label }) => label)).toEqual([
      "Knowledge one",
      "Knowledge two",
    ]);
  });
});

describe("a /side message while its side chat starts", () => {
  const draftKey = "environment-1:thread-1";
  const attachment = {
    type: "file",
    id: "file-1",
    name: "build.log",
    mimeType: "text/plain",
    sizeBytes: 3,
    fileUri: "file:///documents/build.log",
  } as DraftComposerAttachment;
  const settings = {
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    runtimeMode: "approval-required",
    interactionMode: "plan",
  } as const;
  const draft = () => getComposerDraftSnapshot(draftKey);
  const messages = () => draft().sentSideMessages ?? [];
  const text = "/side why?";

  function write() {
    let next = 0;
    uuid.mockImplementation(() => `uuid-${next++}`);
    onTestFinished(() => void uuid.mockImplementation(() => "uuid"));
    setComposerDraftText(draftKey, text);
    appendComposerDraftAttachments(draftKey, [attachment]);
  }
  /** Sends the draft and returns once its side chat may start; `answer` ends the attempt. */
  async function send() {
    const answer = Promise.withResolvers<boolean>();
    const reached = Promise.withResolvers<SideMessageAttempt>();
    const done = sendSideMessage({
      draftKey,
      settings,
      send: (attempt) => {
        reached.resolve(attempt);
        return answer.promise;
      },
    });
    return { attempt: await reached.promise, finish: answer.resolve, done };
  }
  /** Ends the app without saving, and starts it from the file. */
  async function kill() {
    resetComposerDraftsLoadState();
    appAtomRegistry.set(composerDraftsAtom, {});
    ensureComposerDraftsLoaded();
    await waitForComposerDraftsLoaded();
  }

  it.each([false, null])(
    "comes back after the app is killed when the server says %s, and goes out as the same message",
    async (arrived) => {
      write();
      const { attempt } = await send();
      await kill();
      expect(draft().text).toBe("");
      expect(messages()).toMatchObject([{ ...attempt.ids, status: "unconfirmed" }]);
      // The saved message still owns its file.
      await releaseUnusedComposerAttachmentFiles([attachment]);
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

      settleSentSideMessage(draftKey, attempt.ids.messageId, arrived);
      expect(draft()).toMatchObject({ text, attachments: [attachment] });
      expect(sideSendDraft(draft())).toMatchObject(settings);
      // It is still the same message after another restart.
      await flushComposerDrafts();
      await kill();
      settleSentSideMessage(draftKey, attempt.ids.messageId, arrived);
      const again = await send();
      expect(again.attempt).toMatchObject({ ids: attempt.ids, sentBefore: true });
      again.finish(true);
      await again.done;
      expect(messages()).toEqual([]);
      expect(draft()).toMatchObject({ text: "", attachments: [] });
    },
  );

  it.each([false, true])(
    "persists the IDs the real fork and turn commands receive (reuse %s)",
    async (reuse) => {
      write();
      const reused = {
        targetThreadId: ThreadId.make("existing"),
        commandId: CommandId.make("earlier"),
      };
      const success = async () => AsyncResult.success(undefined);
      const sent = await sendSideMessage({
        draftKey,
        settings,
        reusable: reuse ? reused : null,
        send: async (attempt) => {
          const saved = decodePersistedComposerState(
            JSON.parse(composerDraftFileMocks.getDocument()),
          ).drafts[draftKey]!.sentSideMessages![0]!;
          if (reuse)
            expect(saved).toMatchObject({
              targetThreadId: reused.targetThreadId,
              forkCommandId: reused.commandId,
            });
          const result = await startSavedSideChat({
            source: {
              environmentId: EnvironmentId.make("environment-1"),
              threadId: ThreadId.make("thread-1"),
            },
            attempt,
            settings,
            title: "Side chat",
            message: { text: "why?", attachments: [], titleSeed: "why?" },
            forkSideChat: async ({ input }) => {
              expect(input).toMatchObject({
                targetThreadId: saved.targetThreadId,
                commandId: saved.forkCommandId,
              });
              return success();
            },
            loadSideChat: async () => ({
              id: saved.targetThreadId,
              runtimeMode: "approval-required",
              latestRun: null,
              latestUserMessageAt: null,
              lineage: { sideChat: true, parentThreadId: ThreadId.make("thread-1") },
            }),
            hasMessage: async () => false,
            discard: () => {},
            setRuntimeMode: success,
            setInteractionMode: success,
            startTurn: async ({ input }) => {
              expect(input).toMatchObject({
                threadId: saved.targetThreadId,
                commandId: saved.commandId,
                message: { messageId: saved.messageId },
              });
              await kill();
              expect(messages()[0]).toMatchObject(attempt.ids);
              return success();
            },
          });
          expect(result).toBeNull();
          return true;
        },
      });
      expect(sent._tag).toBe("Success");
      expect(messages()).toHaveLength(1);
      settleSentSideMessage(draftKey, messages()[0]!.messageId, true);
      expect(draft().text).toBe("");
    },
  );

  it("does not come back once its side chat has it", async () => {
    write();
    const { attempt } = await send();
    await kill();
    const released = Promise.withResolvers<void>();
    composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
      released.resolve();
      return undefined;
    });
    settleSentSideMessage(draftKey, attempt.ids.messageId, true);
    expect(draft().text).toBe("");
    expect(messages()).toEqual([]);
    await released.promise;
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(attachment.fileUri);
  });

  it("joins what was typed since, before or after the app was killed", async () => {
    write();
    const { attempt } = await send();
    setComposerDraftText(draftKey, "typed before");
    await flushComposerDrafts();
    resetComposerDraftsLoadState();
    appAtomRegistry.set(composerDraftsAtom, {});
    // Typing can start before the file is read.
    setComposerDraftText(draftKey, "typed early");
    ensureComposerDraftsLoaded();
    await waitForComposerDraftsLoaded();
    settleSentSideMessage(draftKey, attempt.ids.messageId, false);
    expect(draft()).toMatchObject({
      text: `typed early\n\ntyped before\n\n${text}`,
      attachments: [attachment],
    });
    expect(messages()).toMatchObject([{ ...attempt.ids, status: "shown" }]);
  });

  it("sends an edited returned question privately with fresh IDs and leaves the note", async () => {
    write();
    const first = await send();
    setComposerDraftText(draftKey, "note for later");
    first.finish(false);
    await first.done;
    setComposerDraftText(draftKey, draft().text + " tweaked");
    expect(sideSendDraft(draft()).text).toBe(text + " tweaked");
    const edited = await send();
    expect(edited.attempt.sentBefore).toBe(false);
    for (const key of Object.keys(first.attempt.ids) as Array<keyof typeof first.attempt.ids>) {
      expect(edited.attempt.ids[key]).not.toBe(first.attempt.ids[key]);
    }
    edited.finish(true);
    await edited.done;
    expect(draft()).toMatchObject({ text: "note for later", attachments: [] });
  });

  it.each([
    "check src/sidebar.tsx",
    "apps/side-panel",
    "src/btwHelpers.ts",
    "explain /side to me",
    "explain /btw to me",
  ])("keeps the original question and IDs when editing the note %s", async (note) => {
    write();
    const first = await send();
    setComposerDraftText(draftKey, note);
    first.finish(false);
    await first.done;
    setComposerDraftText(draftKey, note + " please\n\n" + text);
    expect(sideSendDraft(draft()).text).toBe(text);
    setComposerDraftText(draftKey, "now " + note + " please\n\n" + text);
    expect(sideSendDraft(draft()).text).toBe(text);
    const retry = await send();
    expect(retry.attempt.ids).toEqual(first.attempt.ids);
    retry.finish(true);
    await retry.done;
    expect(draft().text).toBe("now " + note + " please");
  });

  it.each([
    "why does src/sidebar.tsx crash",
    "check apps/side-panel",
    "fix lib/btwHelpers.ts",
    "check /btwfoo",
  ])("releases ordinary text after removing the command from %s", async (body) => {
    write();
    setComposerDraftText(draftKey, "/side " + body);
    const first = await send();
    first.finish(false);
    await first.done;
    setComposerDraftText(draftKey, body);
    const live = draft();
    expect(sideSendDraft(live)).toBe(live);
    expect(live.text).toBe(body);
    expect(messages()).toEqual([]);
  });

  it("never invents a space after a glued command", async () => {
    write();
    const first = await send();
    first.finish(false);
    await first.done;
    setComposerDraftText(draftKey, "note\n\n/side why?");
    setComposerDraftText(draftKey, "note\n\n/sidewhy?");
    await flushComposerDrafts();
    await kill();
    expect(draft().text).toBe("note\n\n/sidewhy?");
    expect(sideSendDraft(draft()).text).toBe("/sidewhy?");
    expect(messages()).toMatchObject([{ edited: true, status: "shown" }]);
  });

  it("leaves an existing literal /side in the note when editing the returned question", async () => {
    write();
    const first = await send();
    const note = "document /side usage";
    setComposerDraftText(draftKey, note);
    first.finish(false);
    await first.done;
    setComposerDraftText(draftKey, draft().text + " edited");
    expect(sideSendDraft(draft()).text).toBe(text + " edited");
    const edited = await send();
    edited.finish(true);
    await edited.done;
    expect(draft().text).toBe(note);
  });

  it("keeps prefix edits on the same retry, even when the blank line disappears", async () => {
    write();
    const first = await send();
    setComposerDraftText(draftKey, "note");
    first.finish(false);
    await first.done;
    setComposerDraftText(draftKey, "changed" + text);
    expect(sideSendDraft(draft()).text).toBe(text);
    const retry = await send();
    expect(retry.attempt.ids).toEqual(first.attempt.ids);
    retry.finish(true);
    await retry.done;
    expect(draft().text).toBe("changed");
    setComposerDraftText(draftKey, "ordinary " + text);
    const ordinary = draft();
    expect(sideSendDraft(ordinary)).toBe(ordinary);
  });

  it("keeps a crossing edit private through reload and separates files and late receipts", async () => {
    write();
    const first = await send();
    const noteFile = { ...attachment, id: "note", fileUri: "file:///documents/note" };
    setComposerDraftText(draftKey, "note");
    appendComposerDraftAttachments(draftKey, [noteFile]);
    first.finish(false);
    await first.done;
    setComposerDraftText(draftKey, "new/sidechanged?");
    expect(sideSendDraft(draft()).text).toBe("new/sidechanged?");
    setComposerDraftText(draftKey, "new\n/side changed?");
    await flushComposerDrafts();
    await kill();
    settleSentSideMessage(draftKey, first.attempt.ids.messageId, true);
    expect(sideSendDraft(draft(), "full-access")).toMatchObject({
      ...settings,
      text: "/side changed?",
      attachments: [attachment],
    });
    const edited = await send();
    expect(edited.attempt.sentBefore).toBe(false);
    edited.finish(true);
    await edited.done;
    expect(draft().text).toMatch(/^new\n\[build\.log\]\(t3-context:\/\/v1\/file\/note\) $/);
    expect(draft().attachments).toEqual([noteFile]);
  });

  it("returns two questions one at a time and releases only the one whose marker is removed", async () => {
    write();
    const first = await send();
    setComposerDraftText(draftKey, "/side second");
    const second = await send();
    setComposerDraftText(draftKey, "later");
    first.finish(false);
    await first.done;
    second.finish(false);
    await second.done;
    setComposerDraftText(draftKey, draft().text + " edited");
    expect(sideSendDraft(draft()).text).toBe(text + " edited");
    const edited = await send();
    edited.finish(true);
    await edited.done;
    settleSentSideMessage(draftKey, second.attempt.ids.messageId, false);
    expect(sideSendDraft(draft()).text).toBe("/side second");
    setComposerDraftText(draftKey, "later\n\nsecond");
    expect(sideSendDraft(draft()).text).toBe("later\n\nsecond");
    expect(messages()).toEqual([]);
  });

  it("never routes a marked returned question to main across random edit histories", async () => {
    write();
    const first = await send();
    setComposerDraftText(draftKey, "note");
    first.finish(false);
    await first.done;
    const returned = draft();
    let seed = 269;
    const pick = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };
    for (let history = 0; history < 10_000; history++) {
      appAtomRegistry.set(composerDraftsAtom, { [draftKey]: returned });
      let note = "note";
      let separator = "\n\n";
      let question = text;
      const steps = 2 + pick(7);
      for (let step = 0; step < steps; step++) {
        const previous = messages()[0]!;
        const priorQuestion = question;
        switch (pick(8)) {
          case 0:
            note = pick(2) ? "later" : "";
            break;
          case 1:
            separator = pick(2) ? "" : "\n";
            break;
          case 2:
            question += " more";
            break;
          case 3:
            question = "/side secret" + pick(100);
            break;
          case 4:
            question += "\n/side another";
            break;
          case 5:
            question = text;
            break;
          case 6:
            note = pick(2) ? "check src/sidebar.tsx and /btwfoo" : "explain /side and /btw to me";
            break;
          case 7:
            question += " apps/side-panel lib/btwTools.ts /sidebar /btwfoo";
            break;
        }
        setComposerDraftText(draftKey, note + separator + question);
        const live = draft();
        const outgoing = sideSendDraft(live);
        const current = messages()[0];
        if (
          question === priorQuestion &&
          (current?.messageId !== previous.messageId ||
            current.commandId !== previous.commandId ||
            current.targetThreadId !== previous.targetThreadId ||
            current.forkCommandId !== previous.forkCommandId)
        ) {
          throw new Error(`history ${history}, step ${step} changed a retry ID`);
        }
        if (outgoing === live || outgoing.text !== question || !live.text.endsWith(outgoing.text)) {
          throw new Error(`history ${history}, step ${step}: ${outgoing.text}`);
        }
      }
      const attempt = await send();
      if (messages()[0]?.draft.text !== question)
        throw new Error(`history ${history} changed the sent text`);
      attempt.finish(true);
      await attempt.done;
      if (draft().text.trim() !== note || messages().length) {
        throw new Error(`history ${history} left private content in the composer`);
      }
    }
    await flushComposerDrafts();
  });

  it("keeps an uncertain send separate from later typing through failure, restart and confirmation", async () => {
    write();
    const first = await send();
    setComposerDraftText(draftKey, "later");
    first.finish(false);
    await first.done;
    expect(draft().text).toBe(`later\n\n${text}`);
    expect(sideSendDraft(draft()).text).toBe(text);
    expect(messages()).toMatchObject([{ ...first.attempt.ids, status: "shown" }]);
    await flushComposerDrafts();
    await kill();
    settleSentSideMessage(draftKey, first.attempt.ids.messageId, null);
    const retry = await send();
    expect(retry.attempt.ids).toEqual(first.attempt.ids);
    expect(draft().text).toBe("later");
    retry.finish(false);
    await retry.done;
    settleSentSideMessage(draftKey, first.attempt.ids.messageId, true);
    expect(draft()).toMatchObject({ text: "later", attachments: [] });
  });

  it.each(["fork", "message", "missing", "used", "unknown", "disk failure"] as const)(
    "saves replacement IDs before another fork and leaves later typing alone (%s)",
    async (reason) => {
      write();
      const first = await send();
      const old = first.attempt.ids;
      first.finish(false);
      await first.done;
      const source = {
        threadId: ThreadId.make("thread-1"),
        environmentId: EnvironmentId.make("environment-1"),
      };
      const discard = vi.fn();
      const success = async () => AsyncResult.success(undefined);
      const denied = (commandType: string, commandId: CommandId) =>
        AsyncResult.failure(
          Cause.fail(
            new OrchestrationV2DispatchCommandError({
              commandType,
              commandId,
              message: "refused",
              cause: Object.assign(new Error("refused"), {
                name: "OrchestratorCommandPreviouslyRejectedError",
              }),
            }),
          ),
        );
      let accepted = 0;
      let replacementForks = 0;
      const saved = () =>
        decodePersistedComposerState(JSON.parse(composerDraftFileMocks.getDocument())).drafts[
          draftKey
        ]!.sentSideMessages![0]!;
      await sendSideMessage({
        draftKey,
        settings,
        send: async (attempt) => {
          setComposerDraftText(draftKey, "typed later");
          if (reason === "disk failure") composerDraftFileMocks.setWriteError(new Error("full"));
          const result = await startSavedSideChat({
            source,
            attempt,
            settings,
            title: "Side chat",
            message: { text: "why?", titleSeed: "why?", attachments: [] },
            discard,
            hasMessage: async () =>
              reason === "unknown"
                ? null
                : reason === "missing" || reason === "disk failure"
                  ? "missing"
                  : reason === "used"
                    ? "used"
                    : false,
            forkSideChat: async ({ input }) => {
              if (input.targetThreadId === old.targetThreadId) {
                return reason === "fork" ? denied("thread.fork", old.forkCommandId) : success();
              }
              replacementForks++;
              expect(saved()).toMatchObject({
                targetThreadId: input.targetThreadId,
                forkCommandId: input.commandId,
              });
              return success();
            },
            loadSideChat: async (id) => ({
              id,
              lineage: { parentThreadId: source.threadId, sideChat: true },
              latestRun: null,
              latestUserMessageAt: null,
              runtimeMode: "full-access",
            }),
            setRuntimeMode: success,
            setInteractionMode: success,
            startTurn: async ({ input }) => {
              if (input.commandId === old.commandId && reason === "message")
                return denied("message.dispatch", old.commandId);
              expect(saved()).toMatchObject({
                targetThreadId: input.threadId,
                commandId: input.commandId,
                messageId: input.message.messageId,
              });
              expect(input.commandId).not.toBe(old.commandId);
              expect(input.message.messageId).not.toBe(old.messageId);
              accepted++;
              return success();
            },
          });
          return result === null;
        },
      });
      composerDraftFileMocks.setWriteError(null);
      const blocked = reason === "unknown" || reason === "disk failure";
      expect(replacementForks).toBe(blocked ? 0 : 1);
      expect(accepted).toBe(blocked ? 0 : 1);
      expect(draft().text).toBe(blocked ? "typed later\n\n" + text : "typed later");
      if (reason === "unknown") {
        expect(messages()).toMatchObject([old]);
        expect(discard).not.toHaveBeenCalled();
      } else expect(discard).toHaveBeenCalledWith(old.targetThreadId);
      await flushComposerDrafts();
    },
  );

  it("ignores a late replacement when a different message owns the draft", async () => {
    write();
    const first = await send();
    first.finish(true);
    await first.done;
    setComposerDraftText(draftKey, "/side other");
    const other = await send();
    const before = appAtomRegistry.get(composerDraftsAtom);
    expect(await first.attempt.replaceIds()).toBe(false);
    expect(appAtomRegistry.get(composerDraftsAtom)).toBe(before);
    other.finish(true);
    await other.done;
  });

  it("merges signed-out text ahead of a shown question without dropping its IDs", async () => {
    const env = EnvironmentId.make("environment-1");
    setComposerDraftText(draftKey, "archived");
    await archiveCloudComposerDrafts("owner", new Set([env]), [env]);
    write();
    const first = await send();
    first.finish(false);
    await first.done;
    await restoreCloudComposerDrafts("owner");
    expect(messages()).toMatchObject([{ ...first.attempt.ids, status: "unconfirmed" }]);
    settleSentSideMessage(draftKey, first.attempt.ids.messageId, false);
    expect(draft().text).toBe("archived\n\n" + text);
    await mergeComposerDraftContent(draftKey, { text: "share", attachments: [] });
    expect(messages()[0]?.messageId).not.toBe(first.attempt.ids.messageId);
    await kill();
    expect(sideSendDraft(draft()).text).toBe(text + "\n\nshare");
  });

  async function returnedQuestion() {
    write();
    const first = await send();
    first.finish(false);
    await first.done;
    await flushComposerDrafts();
    const discard = vi.fn();
    const watch = (read: (controller: AbortController) => Promise<boolean | null>) =>
      watchSideMessage(draftKey, first.attempt.ids.messageId, read, discard, settleSentSideMessage);
    return { watch, discard };
  }

  it("bounds unanswered checks, releases each reply and cancels a waiting recheck", async () => {
    const { watch, discard } = await returnedQuestion();
    vi.useFakeTimers();
    const read = vi.fn(async () => null);
    const stop = watch(read);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(3);
    stop();
    const close = watch(read);
    await vi.advanceTimersByTimeAsync(0);
    close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(4);
    setComposerDraftText(draftKey, "edited");
    expect(discard).not.toHaveBeenCalled();
  });

  it("shares a check until the last screen closes and ignores a late receipt", async () => {
    const { watch } = await returnedQuestion();
    const answer = Promise.withResolvers<boolean>();
    const read = vi.fn((_controller: AbortController) => answer.promise);
    const first = watch(read);
    const second = watch(read);
    expect(read).toHaveBeenCalledOnce();
    const controller = read.mock.calls[0]![0];
    first();
    expect(controller.signal.aborted).toBe(false);
    second();
    expect(controller.signal.aborted).toBe(true);
    answer.resolve(true);
    await answer.promise;
    expect(draft().text).toBe(text);
    expect(messages()).toHaveLength(1);
  });

  it.each([false, true, null])(
    "an edit during a shared check discards once only on explicit absence (%s)",
    async (arrived) => {
      const { watch, discard } = await returnedQuestion();
      const answer = Promise.withResolvers<boolean | null>();
      const read = vi.fn((_controller: AbortController) => answer.promise);
      const first = watch(read);
      const second = watch(read);
      setComposerDraftText(draftKey, "edited");
      first();
      second();
      expect(read.mock.calls[0]![0].signal.aborted).toBe(false);
      expect(discard).not.toHaveBeenCalled();
      answer.resolve(arrived);
      await answer.promise;
      expect(discard).toHaveBeenCalledTimes(arrived === false ? 1 : 0);
      expect(draft().text).toBe("edited");
      expect(messages()).toEqual([]);
    },
  );

  it("discards a verified empty side chat only when its question is edited", async () => {
    write();
    const first = await send();
    first.finish(false);
    await first.done;
    const discard = vi.fn();
    settleSentSideMessage(draftKey, first.attempt.ids.messageId, false, undefined, discard);
    setComposerDraftText(draftKey, "later\n\n" + text);
    expect(discard).not.toHaveBeenCalled();
    setComposerDraftText(draftKey, text + "!");
    expect(discard).toHaveBeenCalledOnce();
  });

  it("never treats a recovered outbox message as a picker change", async () => {
    write();
    const first = await send();
    first.finish(false);
    await first.done;
    const other = {
      modelSelection: { ...settings.modelSelection, model: "another" },
      runtimeMode: "full-access",
      interactionMode: "default",
    } as const;
    updateComposerDraftSettings(draftKey, other, "recovery");
    expect(sideSendDraft(draft(), "full-access")).toMatchObject(settings);
    settleSentSideMessage(draftKey, first.attempt.ids.messageId, true);
    expect(draft()).toMatchObject(other);
  });

  it.each(["failure", "restart", "replacement", "lookup", "sign-out"] as const)(
    "retains picks made while hidden across %s without changing the active attempt",
    async (outcome) => {
      write();
      const first = await send();
      if (outcome === "lookup") await kill();
      const owner = messages()[0];
      const modelSelection = {
        ...settings.modelSelection,
        model: "new",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      updateComposerDraftSettings(draftKey, { modelSelection });
      updateComposerDraftSettings(draftKey, {
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      if (outcome !== "lookup") expect(messages()[0]).toBe(owner);
      if (outcome === "replacement") expect(await first.attempt.replaceIds()).toBe(true);
      if (outcome === "restart") {
        await flushComposerDrafts();
        await kill();
      }
      if (outcome === "sign-out") {
        await archiveCloudComposerDrafts("A", new Set([EnvironmentId.make("environment-1")]), [
          EnvironmentId.make("environment-1"),
        ]);
        await restoreCloudComposerDrafts("A");
      }
      first.finish(false);
      await first.done;
      if (outcome === "restart" || outcome === "lookup" || outcome === "sign-out")
        settleSentSideMessage(draftKey, first.attempt.ids.messageId, false);
      expect(messages()).toMatchObject([
        {
          ...first.attempt.ids,
          status: "shown",
          draft: { modelSelection, interactionMode: "default", runtimeMode: "approval-required" },
        },
      ]);
      expect(draft().runtimeMode).toBe("full-access");
    },
  );

  it("does not schedule another check after an empty result", async () => {
    const { watch } = await returnedQuestion();
    vi.useFakeTimers();
    const read = vi.fn(async () => false);
    const close = watch(read);
    await vi.advanceTimersByTimeAsync(60_000);
    close();
    expect(read).toHaveBeenCalledOnce();
  });

  it("keeps picks on the returned question through parent reconciliation and restart", async () => {
    write();
    const first = await send();
    first.finish(false);
    await first.done;
    const modelSelection = {
      ...settings.modelSelection,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    const h = modelReconciliationHarness(
      EnvironmentId.make("environment-1"),
      ThreadId.make("thread-1"),
    );
    updateComposerDraftSettings(draftKey, { modelSelection });
    h.update({ modelSelection });
    expect(draft().modelSelection).toBeUndefined();
    expect(sideSendDraft(draft())).toMatchObject({ ...settings, modelSelection });
    updateComposerDraftSettings(draftKey, { runtimeMode: "full-access" });
    updateComposerDraftSettings(draftKey, { interactionMode: "default" });
    const choices = { modelSelection, runtimeMode: "full-access", interactionMode: "default" };
    await flushComposerDrafts();
    await kill();
    settleSentSideMessage(draftKey, first.attempt.ids.messageId, null);
    expect(messages()).toMatchObject([{ ...first.attempt.ids, draft: choices }]);
    expect(sideSendDraft(draft(), "full-access")).toMatchObject(choices);
    updateComposerDraftSettings(draftKey, { runtimeMode: "approval-required" });
    expect(messages()[0]?.draft.runtimeMode).toBe("approval-required");
    settleSentSideMessage(draftKey, first.attempt.ids.messageId, true);
    expect(draft().modelSelection).toBeUndefined();
    expect(draft()).toMatchObject({ runtimeMode: "approval-required", interactionMode: "default" });
  });

  it("keeps pending choices on the parent through an edited retry", async () => {
    write();
    const choices = { ...settings, freshContext: true };
    updateComposerDraftSettings(draftKey, choices);
    const first = await send();
    expect(draft()).toMatchObject({ ...choices, text: "", attachments: [] });
    first.finish(false);
    await first.done;
    setComposerDraftText(draftKey, text + " edited");
    expect(sideSendDraft(draft(), "full-access")).toMatchObject(settings);
    expect(sideSendDraft(draft()).freshContext).toBeUndefined();
    const retry = await send();
    retry.finish(true);
    await retry.done;
    expect(draft()).toMatchObject(choices);
  });

  it("revokes an in-flight save when its draft is removed", async () => {
    write();
    composerDraftFileMocks.setOnWrite(() => appAtomRegistry.set(composerDraftsAtom, {}));
    const outbound = vi.fn(async () => true);
    await sendSideMessage({ draftKey, settings, send: outbound });
    expect(outbound).not.toHaveBeenCalled();
  });

  it("invalidates editor events on send, return and confirmation", async () => {
    write();
    const generation = () => appAtomRegistry.get(composerDraftResetAtom(draftKey));
    const initial = generation();
    const first = await send();
    const sent = generation();
    expect(sent).toBeGreaterThan(initial);
    first.finish(false);
    await first.done;
    const restored = generation();
    expect(restored).toBeGreaterThan(sent);
    settleSentSideMessage(draftKey, first.attempt.ids.messageId, true);
    expect(generation()).toBeGreaterThan(restored);
  });

  it("retains archived files and checks interrupted sends alongside new messages after sign-in", async () => {
    write();
    const first = await send();
    const env = EnvironmentId.make("environment-1");
    await archiveCloudComposerDrafts("owner", new Set([env]), [env]);
    first.finish(false);
    await first.done;
    await releaseUnusedComposerAttachmentFiles([attachment]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
    setComposerDraftText(draftKey, "/side newer");
    const newer = await send();
    await restoreCloudComposerDrafts("owner");
    expect(messages()).toContainEqual(
      expect.objectContaining({ ...first.attempt.ids, status: "unconfirmed" }),
    );
    newer.finish(true);
    await newer.done;
    expect(messages()).toHaveLength(1);
  });

  it("keeps a newer file separate and uses the uploaded original on retry", async () => {
    write();
    const first = await send();
    setComposerDraftText(draftKey, "later");
    first.finish(false);
    await first.done;
    const newer = {
      ...attachment,
      id: "newer",
      name: "newer.log",
      fileUri: "file:///documents/newer.log",
    };
    appendComposerDraftAttachments(draftKey, [newer]);
    const uploaded = {
      ...attachment,
      uploadedAttachmentId: ChatAttachmentId.make("uploaded"),
      uploadEnvironmentId: EnvironmentId.make("environment-1"),
    };
    setComposerDraftAttachmentUpload(draftKey, uploaded);
    expect(sideSendDraft(draft()).attachments).toEqual([uploaded]);
    const again = await send();
    expect(again.attempt.ids).toEqual(first.attempt.ids);
    again.finish(true);
    await again.done;
    expect(draft()).toMatchObject({ text: "later", attachments: [newer] });
  });

  it("never lends a recovered message's full access, model, plan or consumed /clear to another send", async () => {
    write();
    updateComposerDraftSettings(draftKey, { freshContext: true });
    const previous = { ...settings, runtimeMode: "full-access" as const };
    await sendSideMessage({ draftKey, settings: previous, send: async () => false });
    setFreshSessionPending(draftKey, false);
    await flushComposerDrafts();
    await kill();
    const id = messages()[0]!.messageId;
    settleSentSideMessage(draftKey, id, null);
    expect(draft().runtimeMode).toBeUndefined();
    expect(sideSendDraft(draft())).toMatchObject(previous);
    expect(sideSendDraft(draft()).freshContext).toBeUndefined();
    expect(sideSendDraft(draft(), "approval-required").runtimeMode).toBe("approval-required");
    updateComposerDraftSettings(draftKey, {
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
    expect(sideSendDraft(draft())).toMatchObject({
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
    settleSentSideMessage(draftKey, id, true);
    expect(draft()).toMatchObject({
      text: "",
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
    expect(draft().freshContext).toBeUndefined();
    expect(draft().modelSelection).toBeUndefined();
    await flushComposerDrafts();
  });

  it("shows only one pending message even on two screens and preserves its attachment once", async () => {
    write();
    const a = await send();
    setComposerDraftText(draftKey, "/side second");
    const b = await send();
    setComposerDraftText(draftKey, "later");
    await flushComposerDrafts();
    await kill();
    for (const { attempt } of [a, a, b, b])
      settleSentSideMessage(draftKey, attempt.ids.messageId, null);
    expect(draft()).toMatchObject({ text: `later\n\n${text}`, attachments: [attachment] });
    expect(messages()).toHaveLength(2);
    settleSentSideMessage(draftKey, a.attempt.ids.messageId, true);
    settleSentSideMessage(draftKey, b.attempt.ids.messageId, false);
    expect(draft()).toMatchObject({ text: "later\n\n/side second", attachments: [] });
    await flushComposerDrafts();
  });

  it("does not send when persistence fails", async () => {
    write();
    composerDraftFileMocks.setWriteError(new Error("full"));
    const outbound = vi.fn(async () => true);
    const result = await sendSideMessage({ draftKey, settings, send: outbound });
    expect(outbound).not.toHaveBeenCalled();
    expect(result._tag).toBe("Failure");
    expect(draft()).toMatchObject({ text, attachments: [attachment] });
  });

  it("times out a stalled save and never sends its late completion, even during retry", async () => {
    vi.useFakeTimers();
    write();
    const gate = Promise.withResolvers<void>();
    let timedOut = false;
    composerDraftFileMocks.setNextWriteBarrier(gate.promise);
    const outbound = vi.fn(async () => true);
    const first = sendSideMessage({ draftKey, settings, send: outbound });
    void first.then(() => {
      timedOut = true;
    });
    await vi.advanceTimersByTimeAsync(6000);
    const beforeRelease = timedOut;
    const restored = draft();
    const retry = sendSideMessage({ draftKey, settings, send: outbound });
    gate.resolve();
    const [a, b] = await Promise.all([first, retry]);
    expect(beforeRelease).toBe(true);
    expect(restored).toMatchObject({ text, attachments: [attachment] });
    expect(a._tag).toBe("Failure");
    expect(b._tag).toBe("Success");
    expect(outbound).toHaveBeenCalledTimes(1);
    await flushComposerDrafts();
    await kill();
    expect(draft()).toMatchObject({ text: "", attachments: [] });
    expect(messages()).toHaveLength(0);
  });

  it("waits for its own snapshot only while typing continues", async () => {
    write();
    let writes = 0;
    composerDraftFileMocks.setOnWrite(() => {
      if (++writes < 6) setComposerDraftText(draftKey, "more" + writes);
    });
    const first = await send();
    expect(writes).toBe(1);
    first.finish(true);
    await first.done;
    expect(draft().text).toBe("more1");
  });

  it("keeps the original IDs when the user removes only the text before the returned message", async () => {
    write();
    const first = await send();
    setComposerDraftText(draftKey, "notes");
    first.finish(false);
    await first.done;
    setComposerDraftText(draftKey, text);
    expect(messages()).toMatchObject([{ ...first.attempt.ids, status: "shown" }]);
    const retry = await send();
    expect(retry.attempt.ids).toEqual(first.attempt.ids);
    retry.finish(false);
    await retry.done;
    expect(draft().text).toBe(text);
  });

  it("skips a damaged message without losing its siblings or another environment's draft", async () => {
    write();
    const first = await send();
    const saved = JSON.parse(composerDraftFileMocks.getDocument()).drafts[draftKey]
      .sentSideMessages[0];
    const other = "environment-2:thread-1";
    const { drafts } = decodePersistedComposerState({
      schemaVersion: 1,
      drafts: {
        [draftKey]: {
          ...DRAFT,
          sentSideMessages: [
            { ...saved, draft: { ...saved.draft, runtimeMode: "broken" } },
            { ...saved, draft: { ...saved.draft, text: "ordinary" } },
            saved,
          ],
        },
        [other]: { ...DRAFT, sentSideMessages: "broken" },
      },
    });
    expect(drafts[other]).toEqual(DRAFT);
    expect(drafts[draftKey]?.sentSideMessages).toMatchObject([{ ...first.attempt.ids }]);
    expect(drafts[draftKey]?.text).toBe(DRAFT.text);
    first.finish(false);
    await first.done;
    await flushComposerDrafts();
  });

  it("is a new message once edited, even back to the same words", async () => {
    write();
    const { attempt, finish, done } = await send();
    finish(false);
    await done;
    updateComposerDraftSettings(draftKey, { runtimeMode: "full-access" });
    expect(messages()).toMatchObject([attempt.ids]);
    setComposerDraftText(draftKey, `${text}!`);
    setComposerDraftText(draftKey, text);
    expect(messages()[0]?.messageId).not.toBe(attempt.ids.messageId);
  });

  it("goes with its environment, and loads from files without it or with a damaged one", async () => {
    write();
    await send();
    await clearComposerDraftsEnvironment(EnvironmentId.make("environment-1"));
    expect(composerDraftFileMocks.getDocument()).not.toContain(text);
    for (const sentSideMessages of [undefined, [{ messageId: 1 }]]) {
      const { drafts } = decodePersistedComposerState({
        schemaVersion: 1,
        drafts: {
          [draftKey]: { ...DRAFT, ...(sentSideMessages ? { sentSideMessages } : {}) },
        },
      });
      expect(drafts[draftKey]?.text).toBe(DRAFT.text);
      expect(drafts[draftKey]?.sentSideMessages ?? []).toEqual([]);
    }
  });
});
