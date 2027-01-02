import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import {
  applyShellStreamEvent,
  createEnvironmentSnapshotAtom,
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { makeThreadProjectionFixture } from "./test-fixtures";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  CommandId,
  MessageId,
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  ComposerContextId,
  type PluginContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import { DEFAULT_MODEL_BY_PROVIDER, type ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { createModelSelection } from "@t3tools/shared/model";

const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CLAUDE_AGENT_INSTANCE = ProviderInstanceId.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");

function toSelections(
  options: Record<string, string | boolean | undefined> | undefined,
): ReadonlyArray<ProviderOptionSelection> {
  const result: Array<ProviderOptionSelection> = [];
  if (!options) return result;
  for (const [id, value] of Object.entries(options)) {
    if (typeof value === "string" || typeof value === "boolean") {
      result.push({ id, value });
    }
  }
  return result;
}
import { afterEach, beforeEach, describe, expect, it, onTestFinished, rs } from "@rstest/core";
import {
  clearAllComposerDraftHistory,
  getOrCreateComposerDraftPayloads,
} from "@t3tools/client-runtime/composer-editor/draft-history-cache";
import { createMemoryStorage } from "./lib/storage";

import {
  COMPOSER_DRAFT_STORAGE_KEY,
  subscribeComposerDraftModelReconciliation,
  deriveEffectiveComposerModelState,
  checkoutPullRequestUrlToLink,
  clearComposerDraftsEnvironment,
  composerTargetKey,
  beginBackgroundDraftSubmissionByRef,
  clearBackgroundDraftSubmissionByRef,
  markPromotedDraftThreadByRef,
  resolveDraftPromotionNavigationTarget,
  selectSavedSends,
  settleSavedSend,
  restoreFailedDraftThread,
  subscribeDraftThreadPromotion,
  subscribeMovedComposerDrafts,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type PersistedComposerThreadDraftState,
  composerFileNeedsReattach,
  hydrateImagesFromPersisted,
  partializeComposerDraftStoreState,
  queuedRunEditDraftId,
  useComposerDraftStore,
  DraftId,
} from "./composerDraftStore";
import { waitForDraftHeroTransition } from "./components/chat/draftHeroTransition";
import {
  addPreparingComposerImages,
  getPreparingComposerImages,
} from "./components/chat/preparingComposerImages";
import { insertInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { buildMessageContext, terminalContextReference } from "./lib/composerContextRecords";
import {
  environmentContextRecord,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { formatTerminalContextReference, type TerminalContextDraft } from "./lib/terminalContext";
import { createDeferredStorage } from "./lib/storage";
import { hostDraftHistory } from "./composerDraftHistory";
import { isSentMessage } from "./composerDraftVersions";
import { isDraftVersionStorageKey } from "@t3tools/client-runtime/state/saved-drafts";
import { questionAttachmentDraftId } from "./questionAttachments";

function makeImage(input: {
  id: string;
  previewUrl: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  lastModified?: number;
}): ComposerImageAttachment {
  const name = input.name ?? "image.png";
  const mimeType = input.mimeType ?? "image/png";
  const sizeBytes = input.sizeBytes ?? 4;
  const lastModified = input.lastModified ?? 1_700_000_000_000;
  const file = new File([new Uint8Array(sizeBytes).fill(1)], name, {
    type: mimeType,
    lastModified,
  });
  return {
    type: "image",
    id: input.id,
    name,
    mimeType,
    sizeBytes: file.size,
    previewUrl: input.previewUrl,
    file,
  };
}

function makeFile(id: string): ComposerFileAttachment {
  const file = new File(["report"], "report.pdf", { type: "application/pdf" });
  return {
    type: "file",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

function makeTerminalContext(input: {
  id: string;
  text?: string;
  terminalId?: string;
  terminalLabel?: string;
  lineStart?: number;
  lineEnd?: number;
}): TerminalContextDraft {
  return {
    id: input.id,
    threadId: ThreadId.make("thread-dedupe"),
    terminalId: input.terminalId ?? "default",
    terminalLabel: input.terminalLabel ?? "Terminal 1",
    lineStart: input.lineStart ?? 4,
    lineEnd: input.lineEnd ?? 5,
    text: input.text ?? "git status\nOn branch main",
    createdAt: "2026-03-13T12:00:00.000Z",
  };
}

function resetComposerDraftStore() {
  useComposerDraftStore.setState({
    rewindingThreadKeys: new Set(),
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    backgroundSubmissionThreadKeys: {},
    promotedDraftRedirects: {},
    stickyModelSelectionByProvider: {},
    stickyOptionsByModelByProvider: {},
    stickyActiveProvider: null,
  });
}

function modelSelection(
  provider: ProviderDriverKind,
  model: string,
  options?: Record<string, string | boolean | undefined>,
): ModelSelection {
  return createModelSelection(defaultInstanceIdForDriver(provider), model, toSelections(options));
}

const TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const OTHER_TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-remote");
const LEGACY_TEST_ENVIRONMENT_ID = EnvironmentId.make("__legacy__");

function threadKeyFor(
  threadId: ThreadId,
  environmentId: EnvironmentId = LEGACY_TEST_ENVIRONMENT_ID,
): string {
  if (environmentId === LEGACY_TEST_ENVIRONMENT_ID) {
    return threadId;
  }
  return scopedThreadKey(scopeThreadRef(environmentId, threadId));
}

function draftFor(threadId: ThreadId, environmentId: EnvironmentId = LEGACY_TEST_ENVIRONMENT_ID) {
  const store = useComposerDraftStore.getState().draftsByThreadKey;
  return store[threadKeyFor(threadId, environmentId)] ?? store[threadId] ?? undefined;
}

function draftByKey(key: string) {
  return useComposerDraftStore.getState().draftsByThreadKey[key] ?? undefined;
}

/** What the app's Send saves with a message. */
const sentAs = (threadId: ThreadId, id = "sent") => ({
  savedSend: {
    kind: "thread" as const,
    deliveries: [
      { threadId, commandId: CommandId.make(`${id}-command`), messageId: MessageId.make(id) },
    ] as const,
    settings: {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      modelSelectionByProvider: {},
      activeProvider: null,
    },
  },
});

describe("composerDraftStore addImages", () => {
  const threadId = ThreadId.make("thread-dedupe");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  let originalRevokeObjectUrl: typeof URL.revokeObjectURL;
  let revokeSpy: ReturnType<typeof rs.fn<(url: string) => void>>;

  beforeEach(() => {
    resetComposerDraftStore();
    originalRevokeObjectUrl = URL.revokeObjectURL;
    revokeSpy = rs.fn();
    URL.revokeObjectURL = revokeSpy;
  });

  afterEach(() => {
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it("deduplicates byte-identical images across calls and keeps distinct bytes", () => {
    // Hydrated copies get fresh lastModified values, like a restored stash or draft.
    const persisted = (id: string, fill: number) => ({
      id,
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 9,
      dataUrl: `data:image/png;base64,${btoa(String.fromCharCode(...new Uint8Array(9).fill(fill)))}`,
    });
    const [first, repeat, different] = hydrateImagesFromPersisted([
      persisted("img-a", 1),
      persisted("img-b", 1),
      persisted("img-c", 2),
    ]);
    const store = useComposerDraftStore.getState();

    expect(store.addImage(threadRef, first!)).toBe(true);
    expect(store.addImage(threadRef, { ...repeat!, previewUrl: "blob:b" })).toBe(false);
    expect(store.addImage(threadRef, different!)).toBe(true);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.images.map((image) => image.id)).toEqual(["img-a", "img-c"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:b");
  });

  it("keeps images in the order they were added when an earlier one is ready last", () => {
    const store = useComposerDraftStore.getState();
    const slow = beginAttachmentAddition();
    const fast = beginAttachmentAddition();
    store.addImages(threadRef, [makeImage({ id: "fast", previewUrl: "blob:fast" })], {
      addition: fast,
    });
    endAttachmentAddition(fast);
    store.addImages(threadRef, [makeImage({ id: "slow", previewUrl: "blob:slow", sizeBytes: 6 })], {
      addition: slow,
    });
    endAttachmentAddition(slow);
    // No addition, like the preview element picker's screenshot: appended.
    store.addImage(threadRef, makeImage({ id: "picked", previewUrl: "blob:picked", sizeBytes: 7 }));

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.images.map((image) => image.id)).toEqual([
      "slow",
      "fast",
      "picked",
    ]);
  });

  it("saves images in draft order when an earlier one is saved last", async () => {
    const store = useComposerDraftStore.getState();
    const first = makeImage({ id: "first", previewUrl: "blob:first" });
    const second = makeImage({ id: "second", previewUrl: "blob:second", sizeBytes: 6 });
    store.addImages(threadRef, [first, second]);
    for (const image of [second, first]) {
      const { id, name, mimeType, sizeBytes } = image;
      const dataUrl = `data:${mimeType};base64,AA==`;
      await store.appendPersistedAttachments(
        threadRef,
        [image],
        [{ id, name, mimeType, sizeBytes, dataUrl }],
      );
    }

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.persistedAttachments.map(({ id }) => id),
    ).toEqual(["first", "second"]);
  });

  it("replaces an edited image in place and keeps its last save on disk when moved", () => {
    const store = useComposerDraftStore.getState();
    const first = makeImage({ id: "first", previewUrl: "blob:first" });
    const second = makeImage({ id: "second", previewUrl: "blob:second", sizeBytes: 6 });
    const threadKey = queuedRunEditDraftId(threadRef, "run:edit");
    store.addImages(threadKey, [first, second]);
    useComposerDraftStore.setState((state) => ({
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [threadKey]: {
          ...state.draftsByThreadKey[threadKey]!,
          persistedAttachments: [first, second].map(({ id, name, mimeType, sizeBytes }) => ({
            id,
            name,
            mimeType,
            sizeBytes,
            dataUrl: `data:${mimeType};base64,AA==`,
          })),
        },
      },
    }));
    const edited = new File([new Uint8Array(12).fill(3)], "second.png", { type: "image/png" });

    const saved = partializeComposerDraftStoreState(useComposerDraftStore.getState());
    expect(store.replaceImageFile(threadKey, "second", edited)).toBe(true);
    store.moveComposerContent(threadKey, threadRef);

    const draft = store.getComposerDraft(threadRef);
    expect(draft?.images.map((image) => image.id)).toEqual(["first", "second"]);
    expect(draft?.images[1]).toMatchObject({ file: edited, sizeBytes: 12 });
    expect(draft?.images[1]?.previewUrl).not.toBe("blob:second");
    expect(draft?.persistedAttachments.map((attachment) => attachment.id)).toEqual(["first"]);
    const moved = partializeComposerDraftStoreState(useComposerDraftStore.getState(), saved);
    expect(moved.draftsByThreadKey[threadKey]).toBeUndefined();
    expect(moved.draftsByThreadKey[scopedThreadKey(threadRef)]?.attachments).toEqual(
      saved.draftsByThreadKey[threadKey]?.attachments,
    );
    expect(revokeSpy).toHaveBeenCalledWith("blob:second");
    expect(store.replaceImageFile(threadRef, "missing", edited)).toBe(false);
  });
});

describe("composerDraftStore file attachments", () => {
  const threadId = ThreadId.make("thread-files");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("persists uploaded file references without including file contents", () => {
    const store = useComposerDraftStore.getState();
    store.addFiles(threadRef, [
      { ...makeFile("file-1"), source: { _tag: "pasted-text" as const } },
    ]);
    store.setFileUpload(threadRef, "file-1", TEST_ENVIRONMENT_ID, "pending-report-pdf");

    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const options = persistApi.getOptions();
    const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());

    expect(persisted.draftsByThreadKey[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]?.files).toEqual(
      [
        {
          id: "file-1",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 6,
          attachmentId: "pending-report-pdf",
          environmentId: TEST_ENVIRONMENT_ID,
          source: { _tag: "pasted-text" },
        },
      ],
    );

    const hydrated = options.merge(persisted, useComposerDraftStore.getState());
    expect(hydrated.draftsByThreadKey[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]?.files).toEqual([
      {
        type: "file",
        id: "file-1",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 6,
        file: null,
        uploadedAttachmentId: "pending-report-pdf",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
        source: { _tag: "pasted-text" },
      },
    ]);
  });

  it("persists a pending file as a needs-reattach marker instead of dropping it", () => {
    const store = useComposerDraftStore.getState();
    store.addFiles(threadRef, [makeFile("file-pending")]);

    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const options = persistApi.getOptions();
    const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());

    expect(persisted.draftsByThreadKey[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]?.files).toEqual(
      [
        {
          id: "file-pending",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 6,
        },
      ],
    );

    const hydrated = options.merge(persisted, useComposerDraftStore.getState());
    const hydratedFiles =
      hydrated.draftsByThreadKey[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]?.files;
    expect(hydratedFiles).toEqual([
      {
        type: "file",
        id: "file-pending",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 6,
        file: null,
      },
    ]);
    expect(hydratedFiles?.every(composerFileNeedsReattach)).toBe(true);
  });

  it("enforces the combined file and image limit across separate updates", () => {
    const store = useComposerDraftStore.getState();
    const images = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
      makeImage({
        id: `image-${index}`,
        name: `image-${index}.png`,
        previewUrl: `blob:image-${index}`,
      }),
    );
    store.addImages(threadRef, images);
    store.addFiles(threadRef, [
      makeFile("file-accepted"),
      { ...makeFile("file-overflow"), name: "other.pdf" },
    ]);
    expect(
      store.addImage(
        threadRef,
        makeImage({ id: "image-overflow", name: "overflow.png", previewUrl: "blob:overflow" }),
      ),
    ).toBe(false);

    const draft = store.getComposerDraft(threadRef);
    expect(draft?.images).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1);
    expect(draft?.files.map((file) => file.id)).toEqual(["file-accepted"]);
  });

  it("replaces a needs-reattach marker when the same file is picked again", () => {
    const store = useComposerDraftStore.getState();
    const marker: ComposerFileAttachment = { ...makeFile("file-marker"), file: null };
    store.addFiles(threadRef, [marker]);
    expect(store.getComposerDraft(threadRef)?.files.every(composerFileNeedsReattach)).toBe(true);

    const repicked = makeFile("file-repicked");
    store.addFiles(threadRef, [repicked]);

    const files = store.getComposerDraft(threadRef)?.files;
    expect(files?.map((file) => file.id)).toEqual(["file-repicked"]);
    expect(files?.[0]?.file).not.toBeNull();
    expect(files?.some(composerFileNeedsReattach)).toBe(false);
  });
});

describe("composerDraftStore terminal contexts", () => {
  const threadId = ThreadId.make("thread-dedupe");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
  });

  it("keeps two selections of the same terminal rows that hold different text", () => {
    const first = makeTerminalContext({
      id: "ctx-1",
      lineStart: 7,
      lineEnd: 7,
      text: "error: foo",
    });
    const second = makeTerminalContext({
      id: "ctx-2",
      lineStart: 7,
      lineEnd: 7,
      text: "hint: bar",
    });

    const store = useComposerDraftStore.getState();
    expect(store.insertTerminalContext(threadRef, "", first, 0)).toBe(true);
    expect(store.insertTerminalContext(threadRef, "", second, 1)).toBe(true);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.terminalContexts.map((context) => context.text)).toEqual([
      "error: foo",
      "hint: bar",
    ]);
  });

  it("inserts terminal contexts at the requested inline prompt position", () => {
    const first = makeTerminalContext({ id: "ctx-1" });
    const second = makeTerminalContext({
      id: "ctx-2",
      terminalLabel: "Terminal 2",
      lineStart: 9,
      lineEnd: 10,
    });
    const firstInsertion = insertInlineContextReference(
      "alpha beta",
      6,
      terminalContextReference(first),
    );
    const secondInsertion = insertInlineContextReference(
      firstInsertion.prompt,
      0,
      terminalContextReference(second),
    );

    expect(
      useComposerDraftStore
        .getState()
        .insertTerminalContext(threadRef, firstInsertion.prompt, first, 0),
    ).toBe(true);
    expect(
      useComposerDraftStore
        .getState()
        .insertTerminalContext(threadRef, secondInsertion.prompt, second, 0),
    ).toBe(true);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.prompt).toBe(
      `${formatTerminalContextReference(second)} alpha ${formatTerminalContextReference(first)} beta`,
    );
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-2", "ctx-1"]);
  });

  it("sanitizes malformed persisted drafts during merge", () => {
    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const mergedState = persistApi.getOptions().merge(
      {
        draftsByThreadId: {
          [threadId]: {
            prompt: "",
            attachments: "not-an-array",
            terminalContexts: "not-an-array",
            provider: "bogus-provider",
            modelOptions: "not-an-object",
          },
        },
        draftThreadsByThreadId: "not-an-object",
        projectDraftThreadIdByProjectKey: "not-an-object",
      },
      useComposerDraftStore.getInitialState(),
    );

    expect(mergedState.draftsByThreadKey[threadKeyFor(threadId)]).toBeUndefined();
    expect(mergedState.draftThreadsByThreadKey).toEqual({});
    expect(mergedState.logicalProjectDraftThreadKeyByLogicalProjectKey).toEqual({});
  });
});

describe("composerDraftStore context persistence", () => {
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("context-persistence"));
  const annotation: PreviewAnnotationPayload = {
    id: "retry-note",
    pageUrl: "http://localhost:3000/checkout",
    pageTitle: "Checkout",
    comment: "Keep the cart after a failed payment",
    elements: [],
    regions: [{ id: "error-region", rect: { x: 10, y: 20, width: 100, height: 50 } }],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: "2026-09-06T10:00:00.000Z",
  };

  beforeEach(resetComposerDraftStore);

  it("restores only referenced plugin chips in the original draft without reinserting their links", () => {
    const store = useComposerDraftStore.getState();
    const scope = { ...threadRef, projectId: ProjectId.make("project") };
    const record: PluginContextRecord = {
      version: 1,
      kind: "plugin",
      contextId: ComposerContextId.make("decision"),
      pluginId: "example/plugin",
      codecId: "citation",
      schemaVersion: 1,
      required: true,
      scope,
      scopePolicy: "block",
      label: "Decision",
      sources: [],
      payload: "private reference",
    };
    const restore = { scope, records: new Map([[record.contextId, record]]) };
    expect(store.addExtensionContext(threadRef, record)).toBe(true);
    const prompt = store.getComposerDraft(threadRef)!.prompt;
    store.setPrompt(threadRef, "");
    expect(store.getComposerDraft(threadRef)?.extensionContexts ?? []).toEqual([]);
    store.setPrompt(threadRef, prompt, restore);
    const restored = store.getComposerDraft(threadRef)!;
    expect(restored).toMatchObject({ prompt, extensionContexts: [record] });
    store.setPrompt(threadRef, prompt + prompt, restore);
    expect(store.getComposerDraft(threadRef)?.extensionContexts).toBe(restored.extensionContexts);
    store.setPrompt(threadRef, prompt.replace("/plugin/", "/thread/"), restore);
    expect(store.getComposerDraft(threadRef)?.extensionContexts ?? []).toEqual([]);
    const other = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("other"));
    store.setPrompt(other, prompt, { ...restore, scope: { ...scope, ...other } });
    expect(store.getComposerDraft(other)?.extensionContexts ?? []).toEqual([]);
  });

  it("registers pasted plugin chips without a second link, up to the record limit", () => {
    const store = useComposerDraftStore.getState();
    const record = (index: number): PluginContextRecord => ({
      version: 1,
      kind: "plugin",
      contextId: ComposerContextId.make(`decision-${index}`),
      pluginId: "example/plugin",
      codecId: "citation",
      schemaVersion: 1,
      required: true,
      scope: { ...threadRef, projectId: ProjectId.make("project") },
      scopePolicy: "block",
      label: "Decision",
      sources: [],
      payload: index,
    });
    store.setPrompt(threadRef, "Compare");
    for (let index = 0; index < COMPOSER_CONTEXT_MAX_RECORDS; index++)
      expect(
        store.addExtensionContext(threadRef, record(index), {
          appendReference: false,
        }),
      ).toBe(true);
    const overflow = record(COMPOSER_CONTEXT_MAX_RECORDS);
    expect(
      store.addExtensionContext(threadRef, overflow, {
        appendReference: false,
      }),
    ).toBe(false);
    const draft = store.getComposerDraft(threadRef);
    expect(draft?.prompt).toBe("Compare");
    expect(draft?.extensionContexts).toHaveLength(COMPOSER_CONTEXT_MAX_RECORDS);
  });

  it("keeps cited extension requests scoped across reload, move, removal and send", () => {
    const scope = { ...threadRef, projectId: ProjectId.make("project") };
    const context = {
      scope,
      pluginId: "example/plugin",
      codecId: "example/plugin/citation",
      schemaVersion: 1,
      releaseId: "release",
      generation: "generation",
      label: "Decision 1",
      reference: "1",
      projectCreatedAt: "project-created",
      threadCreatedAt: "thread-created",
      workspaceRoot: "/project",
      worktreePath: null,
      sessionId: AuthSessionId.make("session"),
      command: "recall 1",
      source: { sourceId: "decision-1", sourceRevision: "v1" },
    };
    const state = useComposerDraftStore.getState();
    const other = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("another-thread"));
    expect(state.setExtensionContext(other, context)).toBe(false);
    expect(state.setExtensionContext(threadRef, context)).toBe(true);
    state.moveComposerContent(threadRef, other);
    expect(state.getComposerDraft(other)).toBeNull();
    const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());
    const hydrate = (record: unknown) =>
      useComposerDraftStore.persist.getOptions().merge!(
        JSON.parse(JSON.stringify(record)),
        useComposerDraftStore.getInitialState(),
      );
    const key = scopedThreadKey(threadRef);
    const hydrated = hydrate(persisted);
    expect(hydrated.draftsByThreadKey[key]).toMatchObject({
      prompt: "",
      extensionContext: context,
    });
    const foreign = {
      ...persisted,
      draftsByThreadKey: { [scopedThreadKey(other)]: persisted.draftsByThreadKey[key] },
    };
    expect(hydrate(foreign).draftsByThreadKey[scopedThreadKey(other)]).toBeUndefined();
    useComposerDraftStore.setState(hydrated);
    expect(state.setExtensionContext(threadRef, null)).toBe(true);
    expect(state.getComposerDraft(threadRef)).toBeNull();
    state.setPrompt(threadRef, "Unrelated draft");
    expect(state.setExtensionContext(threadRef, context)).toBe(false);
    state.clearComposerContent(threadRef);
    expect(state.setExtensionContext(threadRef, context)).toBe(true);
    state.clearComposerContent(threadRef);
    expect(state.getComposerDraft(threadRef)).toBeNull();
  });

  it("preserves snapshots and inline positions through repeated persistence and hydration", () => {
    const terminal = {
      ...makeTerminalContext({ id: "checkout-console" }),
      threadId: threadRef.threadId,
    };
    const store = useComposerDraftStore.getState();
    store.addTerminalContexts(threadRef, [terminal]);
    store.addPreviewAnnotation(threadRef, annotation);
    const terminalLink = formatTerminalContextReference(terminal);
    const prompt = `Inspect!${terminalLink}. Apply![Retry note](t3-context://v1/preview-annotation/preview-annotation_retry-note). Compare ${terminalLink} again.`;
    store.setPrompt(threadRef, prompt);
    let state = useComposerDraftStore.getState();
    const merge = useComposerDraftStore.persist.getOptions().merge!;

    for (let reload = 0; reload < 3; reload++) {
      state = merge(
        JSON.parse(JSON.stringify(partializeComposerDraftStoreState(state))),
        useComposerDraftStore.getInitialState(),
      );
      const draft = state.draftsByThreadKey[scopedThreadKey(threadRef)];
      expect(draft?.prompt).toBe(prompt);
      expect(draft?.terminalContexts).toEqual([terminal]);
      expect(draft?.previewAnnotations).toEqual([annotation]);
    }
  });

  const storedValues = (storage: ReturnType<typeof createMemoryStorage>) =>
    Array.from({ length: storage.length }, (_, index) => storage.getItem(storage.key(index)!)!);

  // regression: #65349 a desktop crash brought back an older draft Chromium had already committed
  it("asks the desktop app to commit a draft once it is saved", async () => {
    const storage = createMemoryStorage();
    const committed: unknown[] = [];
    const flushLocalStorage = async () => {
      committed.push(storedValues(storage).join("\n"));
    };
    rs.stubGlobal("localStorage", storage);
    rs.stubGlobal(
      "window",
      Object.assign(new EventTarget(), { desktopBridge: { flushLocalStorage } }),
    );
    rs.useFakeTimers();
    rs.resetModules();
    try {
      const { useComposerDraftStore: store } = await import("./composerDraftStore");
      const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("crash-thread"));
      store.getState().setPrompt(threadRef, "the new text");
      await rs.advanceTimersByTimeAsync(300);
      expect(committed.at(-1)).toContain("the new text");
    } finally {
      rs.useRealTimers();
      rs.unstubAllGlobals();
      rs.resetModules();
    }
  });

  // regression: #35010 typing a draft in one tab erased drafts another tab saved after it loaded
  it("keeps a draft another tab saved after this tab loaded", async () => {
    const sharedStorage = createMemoryStorage();
    rs.stubGlobal("localStorage", sharedStorage);
    rs.stubGlobal("window", new EventTarget());
    rs.useFakeTimers();
    rs.resetModules();
    try {
      const thisTab = await import("./composerDraftStore");
      rs.resetModules();
      const otherTab = await import("./composerDraftStore");
      const betaRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("beta-new-thread"));
      const alphaRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("alpha-new-thread"));

      otherTab.useComposerDraftStore.getState().setPrompt(betaRef, "beta draft");
      await rs.advanceTimersByTimeAsync(300);
      window.dispatchEvent(
        Object.assign(new Event("storage"), { key: COMPOSER_DRAFT_STORAGE_KEY }),
      );
      const before = sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
      thisTab.useComposerDraftStore.getState().setPrompt(alphaRef, "alpha draft");
      rs.spyOn(sharedStorage, "getItem").mockImplementationOnce(() => {
        throw new Error("Storage temporarily unavailable");
      });
      await rs.advanceTimersByTimeAsync(300);
      expect(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toBe(before);

      window.dispatchEvent(new Event("beforeunload"));
      rs.resetModules();
      const laterTab = (await import("./composerDraftStore")).useComposerDraftStore.getState();
      expect(laterTab.getComposerDraft(betaRef)?.prompt).toBe("beta draft");
      expect(laterTab.getComposerDraft(alphaRef)?.prompt).toBe("alpha draft");
    } finally {
      rs.useRealTimers();
      rs.unstubAllGlobals();
      rs.resetModules();
    }
  });

  describe("a draft open in two tabs", () => {
    type DraftStore = typeof useComposerDraftStore;
    type DraftActions = ReturnType<DraftStore["getState"]>;
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("two-tab-thread"));
    const image = {
      id: "first",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 1,
      dataUrl: "data:image/png;base64,AA==",
    };
    let sharedStorage: ReturnType<typeof createMemoryStorage>;

    beforeEach(() => {
      sharedStorage = createMemoryStorage();
      rs.stubGlobal("localStorage", sharedStorage);
      rs.stubGlobal("window", new EventTarget());
      rs.useFakeTimers();
    });
    afterEach(() => {
      rs.useRealTimers();
      rs.unstubAllGlobals();
      rs.resetModules();
    });

    const openStore = async (): Promise<DraftStore> => {
      rs.resetModules();
      rs.stubGlobal("sessionStorage", createMemoryStorage());
      return (await import("./composerDraftStore")).useComposerDraftStore;
    };
    /** What a tab opened now shows. */
    const savedDraft = async () => {
      const draft = (await openStore()).getState().getComposerDraft(threadRef);
      return { prompt: draft?.prompt, attachments: draft?.persistedAttachments };
    };
    const saveFirstImage = async (uploader: DraftActions) => {
      uploader.setPrompt(threadRef, "uploader draft");
      uploader.addImages(threadRef, hydrateImagesFromPersisted([image]));
      await uploader.syncPersistedAttachments(threadRef, [image]);
      await rs.advanceTimersByTimeAsync(300);
      expect(await savedDraft()).toMatchObject({ prompt: "uploader draft", attachments: [image] });
    };
    /** Both tabs load what `seed` saved. */
    const openTabs = async (seed: (uploader: DraftActions) => void) => {
      const uploader = (await openStore()).getState();
      seed(uploader);
      await rs.advanceTimersByTimeAsync(300);
      const editorStore = await openStore();
      return { uploader, editor: editorStore.getState(), editorStore };
    };
    const openEditorBeforeUpload = async (seed: (uploader: DraftActions) => void) => {
      const { uploader, editor } = await openTabs(seed);
      await saveFirstImage(uploader);
      return editor;
    };
    const seedText = (uploader: DraftActions) => uploader.setPrompt(threadRef, "draft");
    const seedSettings = (uploader: DraftActions) =>
      uploader.setRuntimeMode(threadRef, "approval-required");

    it("distinguishes another tab's unsent work from a draft just cleared here", async () => {
      const { uploader, editor } = await openTabs(seedSettings);
      const { hasComposerDraftFromAnotherTab } = await import("./composerDraftStore");
      expect(hasComposerDraftFromAnotherTab(threadRef)).toBe(false);

      seedText(uploader);
      await rs.advanceTimersByTimeAsync(300);
      expect(hasComposerDraftFromAnotherTab(threadRef)).toBe(true);

      editor.setPrompt(threadRef, "local draft");
      await rs.advanceTimersByTimeAsync(300);
      editor.setPrompt(threadRef, "");
      expect(hasComposerDraftFromAnotherTab(threadRef)).toBe(true);

      uploader.setPrompt(threadRef, "");
      await rs.advanceTimersByTimeAsync(300);
      expect(hasComposerDraftFromAnotherTab(threadRef)).toBe(false);
    });

    it("keeps the first image the other tab saved when this tab edits the prompt", async () => {
      const editor = await openEditorBeforeUpload(seedText);
      editor.setPrompt(threadRef, "edited draft");
      await rs.advanceTimersByTimeAsync(300);
      expect(await savedDraft()).toMatchObject({ prompt: "edited draft", attachments: [image] });
    });

    it.each([
      ["a saved draft", seedText, "follow-up"],
      ["no saved draft", () => {}, "follow-up"],
      ["only a runtime mode saved", seedSettings, "follow-up"],
    ])(
      "does not give the other tab's image to a follow-up typed right after a send: %s",
      async (_name, seed, followUp) => {
        const editor = await openEditorBeforeUpload(seed);
        editor.setPrompt(threadRef, "sent message");
        editor.clearComposerContent(threadRef);
        editor.setPrompt(threadRef, followUp);
        await rs.advanceTimersByTimeAsync(300);
        expect(await savedDraft()).toMatchObject({ prompt: followUp, attachments: [] });
      },
    );

    it.each([
      ["during", false],
      ["after", true],
    ])(
      "does not give an image saved while a message uploads to a follow-up typed %s the upload",
      async (_name, finishUpload) => {
        const { uploader, editor } = await openTabs(seedText);
        const { settleSavedSend } = await import("./composerDraftStore");
        editor.clearComposerContent(threadRef, sentAs(threadRef.threadId));
        await rs.advanceTimersByTimeAsync(300);
        await saveFirstImage(uploader);
        if (finishUpload) settleSavedSend(MessageId.make("sent"));
        editor.setPrompt(threadRef, "follow-up");
        await rs.advanceTimersByTimeAsync(300);
        expect(await savedDraft()).toMatchObject({ prompt: "follow-up", attachments: [] });
      },
    );

    it("does not give the other tab's image to a follow-up typed after an upload finishes", async () => {
      const editor = await openEditorBeforeUpload(seedText);
      const { settleSavedSend } = await import("./composerDraftStore");
      editor.clearComposerContent(threadRef, sentAs(threadRef.threadId));
      await rs.advanceTimersByTimeAsync(300);
      settleSavedSend(MessageId.make("sent"));
      editor.setPrompt(threadRef, "follow-up");
      await rs.advanceTimersByTimeAsync(300);
      expect(await savedDraft()).toMatchObject({ prompt: "follow-up", attachments: [] });
    });

    it("keeps the other tab's image when a discarded draft is restored before it is saved", async () => {
      const { uploader, editor, editorStore } = await openTabs(seedText);
      await saveFirstImage(uploader);
      const key = scopedThreadKey(threadRef);
      const discarded = editorStore.getState().draftsByThreadKey[key]!;
      editor.clearComposerContent(threadRef);
      editorStore.setState((state) => ({
        draftsByThreadKey: { ...state.draftsByThreadKey, [key]: discarded },
      }));
      await rs.advanceTimersByTimeAsync(300);
      expect(await savedDraft()).toMatchObject({ prompt: "uploader draft", attachments: [image] });
    });

    // regression: #65246 every pause in typing wrote the pictures of all unsent drafts again
    it("moves pictures out of an older save once, then typing elsewhere leaves them alone", async () => {
      const key = scopedThreadKey(threadRef);
      const otherRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("no-picture"));
      const older = JSON.stringify({
        version: 9,
        state: {
          draftsByThreadKey: { [key]: { prompt: "older", attachments: [image] } },
          draftThreadsByThreadKey: {},
          logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        },
      });
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, older);
      const save = sharedStorage.setItem;
      const write = rs.spyOn(sharedStorage, "setItem");
      const pictureWrites = () =>
        write.mock.calls.filter(([, value]) => value.includes(image.dataUrl));
      // A full storage refuses the picture: the older save must stay whole.
      write.mockImplementation((name, value) => {
        if (value !== older && value.includes(image.dataUrl)) {
          throw new Error("QuotaExceededError");
        }
        save(name, value);
      });
      const editor = (await openStore()).getState();
      editor.setPrompt(otherRef, "a");
      await rs.advanceTimersByTimeAsync(300);
      expect(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toBe(older);

      write.mockClear();
      write.mockImplementation(save);
      for (const prompt of ["ab", "abc", "abcd"]) {
        editor.setPrompt(otherRef, prompt);
        await rs.advanceTimersByTimeAsync(300);
        if (prompt === "ab") write.mockClear();
      }
      expect(pictureWrites()).toEqual([]);
      expect(await savedDraft()).toMatchObject({ prompt: "older", attachments: [image] });
    });

    it("leaves the other tab's draft alone after a send with no follow-up", async () => {
      const editor = await openEditorBeforeUpload(seedSettings);
      editor.setPrompt(threadRef, "sent message");
      editor.clearComposerContent(threadRef);
      await rs.advanceTimersByTimeAsync(300);
      expect(await savedDraft()).toMatchObject({ prompt: "uploader draft", attachments: [image] });
    });
  });

  const readSavedDraft = (storage: ReturnType<typeof createMemoryStorage>) =>
    hostDraftHistory()
      .readDraftVersions(storage, isSentMessage)
      .find(({ draftKey }) => draftKey === scopedThreadKey(threadRef))?.content as
      | PersistedComposerThreadDraftState
      | undefined;

  // regression: #69749 text typed while storage was full disappeared on reload without a word
  it("warns when a full storage refuses a text draft", async () => {
    const sharedStorage = createMemoryStorage();
    rs.stubGlobal("localStorage", sharedStorage);
    rs.stubGlobal("window", new EventTarget());
    rs.useFakeTimers();
    rs.resetModules();
    try {
      const { toastManager } = await import("./components/ui/toast");
      const notify = rs.spyOn(toastManager, "add");
      const store = (await import("./composerDraftStore")).useComposerDraftStore.getState();
      store.setPrompt(threadRef, "saved");
      await rs.advanceTimersByTimeAsync(300);
      expect(readSavedDraft(sharedStorage)?.prompt).toBe("saved");
      expect(notify).not.toHaveBeenCalled();

      const save = sharedStorage.setItem;
      rs.spyOn(sharedStorage, "setItem").mockImplementation((name, value) => {
        if (isDraftVersionStorageKey(name)) {
          throw new DOMException("Storage is full", "QuotaExceededError");
        }
        save(name, value);
      });
      store.setPrompt(threadRef, "saved, then edited");
      await rs.advanceTimersByTimeAsync(300);
      expect(readSavedDraft(sharedStorage)?.prompt).toBe("saved");
      expect(notify).toHaveBeenCalled();

      rs.mocked(sharedStorage.setItem).mockRestore();
      window.dispatchEvent(new Event("beforeunload"));
      expect(readSavedDraft(sharedStorage)?.prompt).toBe("saved, then edited");
    } finally {
      rs.useRealTimers();
      rs.unstubAllGlobals();
      rs.resetModules();
    }
  });

  it("saves the text beside a picture that does not fit", async () => {
    const sharedStorage = createMemoryStorage();
    rs.stubGlobal("localStorage", sharedStorage);
    rs.stubGlobal("window", new EventTarget());
    rs.useFakeTimers();
    rs.resetModules();
    try {
      const { toastManager } = await import("./components/ui/toast");
      const notify = rs.spyOn(toastManager, "add");
      const store = (await import("./composerDraftStore")).useComposerDraftStore;
      const image = makeImage({ id: "img-large", previewUrl: "blob:img-large" });
      const dataUrl = "data:image/png;base64,AA==";
      const save = sharedStorage.setItem;
      rs.spyOn(sharedStorage, "setItem").mockImplementation((name, value) => {
        if (value.includes(dataUrl))
          throw new DOMException("Storage is full", "QuotaExceededError");
        save(name, value);
      });
      const { id, name, mimeType, sizeBytes } = image;
      store.getState().setPrompt(threadRef, "text beside it");
      store.getState().addImage(threadRef, image);
      await store
        .getState()
        .syncPersistedAttachments(threadRef, [{ id, name, mimeType, sizeBytes, dataUrl }]);
      await rs.advanceTimersByTimeAsync(300);

      const key = scopedThreadKey(threadRef);
      expect(readSavedDraft(sharedStorage)).toMatchObject({
        prompt: expect.stringContaining("text beside it"),
        attachments: [],
      });
      expect(store.getState().draftsByThreadKey[key]?.nonPersistedImageIds).toEqual([id]);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      rs.useRealTimers();
      rs.unstubAllGlobals();
      rs.resetModules();
    }
  });

  it("keeps a new image saved when its verification flush cannot read storage", async () => {
    const sharedStorage = createMemoryStorage();
    rs.stubGlobal("localStorage", sharedStorage);
    rs.stubGlobal("window", new EventTarget());
    rs.useFakeTimers();
    rs.resetModules();
    try {
      const tab = await import("./composerDraftStore");
      const store = tab.useComposerDraftStore.getState();
      store.setPrompt(threadRef, "with image");
      await rs.advanceTimersByTimeAsync(300);

      const image = makeImage({ id: "img-retry", previewUrl: "blob:img-retry" });
      store.addImage(threadRef, image);
      const attachment = {
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        dataUrl: "data:image/png;base64,AA==",
      };
      rs.spyOn(sharedStorage, "getItem").mockImplementationOnce(() => {
        throw new Error("Storage temporarily unavailable");
      });
      expect(await store.syncPersistedAttachments(threadRef, [attachment])).toBe(false);

      const draft = () =>
        tab.useComposerDraftStore.getState().draftsByThreadKey[scopedThreadKey(threadRef)];
      expect(draft()?.persistedAttachments).toEqual([attachment]);
      expect(draft()?.nonPersistedImageIds).toEqual([image.id]);
      window.dispatchEvent(new Event("beforeunload"));
      expect(draft()?.nonPersistedImageIds).toEqual([]);
      rs.resetModules();
      const laterTab = (await import("./composerDraftStore")).useComposerDraftStore.getState();
      expect(laterTab.getComposerDraft(threadRef)?.persistedAttachments).toEqual([attachment]);
    } finally {
      rs.useRealTimers();
      rs.unstubAllGlobals();
      rs.resetModules();
    }
  });
});

describe("composerDraftStore thread contexts", () => {
  const threadId = ThreadId.make("thread-with-context");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const attached = threadContextRecord(
    scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("attached-thread")),
    "Fix [login] flow",
  );

  beforeEach(resetComposerDraftStore);

  it("attaches once per thread, appends one chip, and survives persistence", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "Compare with");
    store.addThreadContexts(threadRef, [attached]);
    store.addThreadContexts(threadRef, [attached, { ...attached, title: "renamed" }]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.threadContexts).toEqual([attached]);
    expect(attached.label).toBe("Fix login flow");
    expect(draft?.prompt).toBe(
      `Compare with [${attached.label}](t3-context://v1/thread/${attached.contextId}) `,
    );

    const merge = useComposerDraftStore.persist.getOptions().merge!;
    const hydrated = merge(
      JSON.parse(
        JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
      ),
      useComposerDraftStore.getInitialState(),
    );
    expect(hydrated.draftsByThreadKey[scopedThreadKey(threadRef)]?.threadContexts).toEqual([
      attached,
    ]);
    expect(hydrated.draftsByThreadKey[scopedThreadKey(threadRef)]?.prompt).toBe(draft?.prompt);
  });
});

describe("composerDraftStore environment contexts", () => {
  const threadId = ThreadId.make("thread-with-machine");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const vps = environmentContextRecord(EnvironmentId.make("environment-vps"), "Hetzner [vps]");

  beforeEach(resetComposerDraftStore);

  it("mentions a machine once, survives persistence, and sends only its identity", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "Run it on");
    store.addEnvironmentContexts(threadRef, [vps]);
    store.addEnvironmentContexts(threadRef, [{ ...vps, label: "renamed" }]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.environmentContexts).toEqual([vps]);
    expect(vps.label).toBe("Hetzner vps");
    expect(draft?.prompt).toBe(
      `Run it on [${vps.label}](t3-context://v1/environment/${vps.contextId}) `,
    );

    const merge = useComposerDraftStore.persist.getOptions().merge!;
    const hydrated = merge(
      JSON.parse(
        JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
      ),
      useComposerDraftStore.getInitialState(),
    );
    const restored = hydrated.draftsByThreadKey[scopedThreadKey(threadRef)];
    expect(restored?.environmentContexts).toEqual([vps]);
    expect(restored?.prompt).toBe(draft?.prompt);

    expect(
      buildMessageContext({
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: [],
        environmentContexts: restored?.environmentContexts ?? [],
      })?.records,
    ).toEqual([
      {
        version: 1,
        kind: "environment",
        contextId: vps.contextId,
        label: "Hetzner vps",
        environmentId: "environment-vps",
      },
    ]);
  });
});

describe("composerDraftStore project draft thread mapping", () => {
  const projectId = ProjectId.make("project-a");
  const otherProjectId = ProjectId.make("project-b");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, projectId);
  const otherProjectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, otherProjectId);
  const remoteProjectRef = scopeProjectRef(OTHER_TEST_ENVIRONMENT_ID, projectId);
  const threadId = ThreadId.make("thread-a");
  const otherThreadId = ThreadId.make("thread-b");
  const draftId = DraftId.make("draft-a");
  const otherDraftId = DraftId.make("draft-b");
  const localDraftId = DraftId.make("draft-local");
  const remoteDraftId = DraftId.make("draft-remote");

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it.each(["block", "remove", "retain"])(
    "recovers an inline plugin draft and honors %s on a project move",
    (scopePolicy) => {
      const store = useComposerDraftStore.getState();
      store.setProjectDraftThreadId(projectRef, draftId, { threadId });
      const saved = partializeComposerDraftStoreState(useComposerDraftStore.getState());
      const record = {
        version: 1,
        kind: "plugin",
        contextId: "build",
        pluginId: "example/build",
        codecId: "excerpt",
        schemaVersion: 1,
        required: true,
        scope: { ...projectRef, threadId },
        scopePolicy,
        label: "Build",
        sources: [{ sourceId: "build", sourceRevision: "r1" }],
        payload: { lines: ["done"] },
        prepared: { releaseId: "v1", text: "Previous send", sources: [] },
      };
      const hydrated = useComposerDraftStore.persist.getOptions().merge!(
        {
          ...saved,
          draftsByThreadKey: {
            [draftId]: {
              prompt: "Review [Private](t3-context://v1/plugin/private)",
              attachments: [],
              extensionContexts: [
                record,
                ...["private", "unlinked"].map((contextId) => ({
                  ...record,
                  contextId,
                  scope: { ...otherProjectRef, threadId },
                  scopePolicy: "remove",
                })),
              ],
            },
          },
        },
        useComposerDraftStore.getInitialState(),
      );
      useComposerDraftStore.setState(hydrated);
      const before = store.getComposerDraft(draftId);
      expect(before?.prompt).toContain("Review");
      expect(before?.prompt).not.toContain("plugin/private");
      expect(before?.prompt).not.toContain("plugin/unlinked");
      expect(before?.prompt).toContain("t3-context://v1/plugin/build");
      expect(before?.extensionContexts).toEqual([record]);
      expect(before?.extensionContext).toBeUndefined();
      store.setProjectDraftThreadId(otherProjectRef, draftId, { threadId });
      const after = store.getComposerDraft(draftId);
      if (scopePolicy === "block") {
        expect(store.getDraftSession(draftId)?.projectId).toBe(projectId);
        expect(after).toBe(before);
        return;
      }
      expect(store.getDraftSession(draftId)?.projectId).toBe(otherProjectId);
      if (scopePolicy === "remove") {
        expect(after?.prompt.trim()).toBe("Review");
        expect(after?.extensionContexts ?? []).toEqual([]);
      } else {
        expect(after?.extensionContexts?.[0]?.payload).toEqual(record.payload);
        expect(after?.extensionContexts?.[0]?.prepared).toBeUndefined();
        store.setPrompt(draftId, `${after?.prompt} ![a.png](t3-context://v1/image/a)`);
        expect(store.getComposerDraft(draftId)?.extensionContexts).toBe(after?.extensionContexts);
        store.setPrompt(draftId, "Replaced");
        expect(store.getComposerDraft(draftId)?.extensionContexts ?? []).toEqual([]);
      }
    },
  );

  it("clears composer data for one environment without touching another", () => {
    const store = useComposerDraftStore.getState();
    const localThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    const remoteThreadRef = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, otherThreadId);
    const localQueuedEditDraftId = queuedRunEditDraftId(localThreadRef, "run:local");
    const remoteQueuedEditDraftId = queuedRunEditDraftId(remoteThreadRef, "run:remote");
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = rs.fn<(url: string) => void>();
    URL.revokeObjectURL = revokeSpy;

    try {
      store.setProjectDraftThreadId(projectRef, localDraftId, { threadId });
      store.setProjectDraftThreadId(remoteProjectRef, remoteDraftId, {
        threadId: otherThreadId,
      });
      store.setPrompt(localDraftId, "local draft");
      store.setPrompt(remoteDraftId, "remote draft");
      store.addImage(localDraftId, makeImage({ id: "img-local", previewUrl: "blob:local-draft" }));
      store.setPrompt(localThreadRef, "local thread draft");
      store.setPrompt(remoteThreadRef, "remote thread draft");
      store.setPrompt(localQueuedEditDraftId, "local queued edit");
      store.addImage(
        localQueuedEditDraftId,
        makeImage({ id: "img-local-queued", previewUrl: "blob:local-queued-edit" }),
      );
      store.setPrompt(remoteQueuedEditDraftId, "remote queued edit");
      useComposerDraftStore.setState({
        rewindingThreadKeys: new Set([
          threadKeyFor(threadId, TEST_ENVIRONMENT_ID),
          threadKeyFor(otherThreadId, OTHER_TEST_ENVIRONMENT_ID),
        ]),
      });

      onTestFinished(clearAllComposerDraftHistory);
      const cachedChips = (draftKey: string) =>
        getOrCreateComposerDraftPayloads(
          draftKey,
          () => new Set(["deleted chip"]),
          (chips) => chips.clear(),
        );
      // An emptied draft keeps its undo history without a store row.
      const emptiedLocalChips = cachedChips(
        composerTargetKey(scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("thread-emptied"))),
      );
      const localDraftChips = cachedChips(localDraftId);
      const remoteThreadChips = cachedChips(composerTargetKey(remoteThreadRef));

      clearComposerDraftsEnvironment(TEST_ENVIRONMENT_ID);

      expect(emptiedLocalChips.size).toBe(0);
      expect(localDraftChips.size).toBe(0);
      expect(remoteThreadChips.size).toBe(1);

      const next = useComposerDraftStore.getState();
      expect([...next.rewindingThreadKeys]).toEqual([
        threadKeyFor(otherThreadId, OTHER_TEST_ENVIRONMENT_ID),
      ]);
      expect(next.getDraftThreadByProjectRef(projectRef)).toBeNull();
      expect(next.getDraftThreadByProjectRef(remoteProjectRef)).not.toBeNull();
      expect(next.getComposerDraft(localDraftId)).toBeNull();
      expect(next.getComposerDraft(remoteDraftId)?.prompt).toBe("remote thread draft");
      expect(next.getComposerDraft(localThreadRef)).toBeNull();
      expect(next.getComposerDraft(remoteThreadRef)?.prompt).toBe("remote thread draft");
      expect(next.getComposerDraft(localQueuedEditDraftId)).toBeNull();
      expect(next.getComposerDraft(remoteQueuedEditDraftId)?.prompt).toBe("remote queued edit");
      expect(revokeSpy).toHaveBeenCalledWith("blob:local-draft");
      expect(revokeSpy).toHaveBeenCalledWith("blob:local-queued-edit");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("clears an environment's question attachment drafts", () => {
    const store = useComposerDraftStore.getState();
    const localQuestionDraftId = questionAttachmentDraftId(
      TEST_ENVIRONMENT_ID,
      threadId,
      "request-1",
      "question-1",
    );
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = rs.fn<(url: string) => void>();
    URL.revokeObjectURL = revokeSpy;

    try {
      store.setPrompt(localQuestionDraftId, "question answer");
      store.addImages(localQuestionDraftId, [
        makeImage({ id: "img-question", previewUrl: "blob:local-question" }),
      ]);

      clearComposerDraftsEnvironment(TEST_ENVIRONMENT_ID);

      const next = useComposerDraftStore.getState();
      expect(next.getComposerDraft(localQuestionDraftId)).toBeNull();
      expect(partializeComposerDraftStoreState(next).draftsByThreadKey).not.toHaveProperty(
        localQuestionDraftId,
      );
      expect(revokeSpy).toHaveBeenCalledWith("blob:local-question");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("does not save an environment's message that is still uploading after it is removed", () => {
    const store = useComposerDraftStore.getState();
    const localThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    const localThreadKey = threadKeyFor(threadId, TEST_ENVIRONMENT_ID);
    store.setPrompt(localThreadRef, "message being sent");
    store.clearComposerContent(localThreadRef, sentAs(threadId));
    expect(useComposerDraftStore.getState().savedSendsByThreadKey).toHaveProperty(localThreadKey);

    clearComposerDraftsEnvironment(TEST_ENVIRONMENT_ID);

    const next = useComposerDraftStore.getState();
    expect(next.savedSendsByThreadKey).not.toHaveProperty(localThreadKey);
    expect(partializeComposerDraftStoreState(next).draftsByThreadKey).not.toHaveProperty(
      localThreadKey,
    );
  });

  it("keeps a group draft apart from the project's ordinary draft, through a reload", () => {
    const store = useComposerDraftStore.getState();
    const group = { id: "group-1", name: "Launch" };
    const logicalKey = scopedProjectKey(projectRef);
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "ordinary draft");
    store.setLogicalProjectDraftThreadId(logicalKey, projectRef, otherDraftId, {
      threadId: otherThreadId,
      group,
    });

    // An ordinary New thread still opens its own draft, and never the group's.
    const next = useComposerDraftStore.getState();
    expect(next.getDraftSessionByLogicalProjectKey(logicalKey)?.draftId).toBe(draftId);
    expect(next.getComposerDraft(draftId)?.prompt).toBe("ordinary draft");
    expect(next.getDraftSessionByLogicalProjectKey(logicalKey, group.id)?.draftId).toBe(
      otherDraftId,
    );

    // The empty group draft keeps its group when it moves machine and when the app reloads.
    next.setDraftThreadContext(otherDraftId, { projectRef: remoteProjectRef });
    const state = useComposerDraftStore.getState();
    const hydrated = useComposerDraftStore.persist.getOptions().merge!(
      JSON.parse(JSON.stringify(partializeComposerDraftStoreState(state))),
      useComposerDraftStore.getInitialState(),
    );
    expect(hydrated.draftThreadsByThreadKey[otherDraftId]).toMatchObject({
      environmentId: OTHER_TEST_ENVIRONMENT_ID,
      logicalProjectKey: logicalKey,
      group,
    });
    expect(hydrated.draftThreadsByThreadKey[draftId]?.group).toBeUndefined();
    expect(hydrated.logicalProjectDraftThreadKeyByLogicalProjectKey[logicalKey]).toBe(draftId);
  });

  it("rotates a failed bootstrap thread id without losing its draft", () => {
    const store = useComposerDraftStore.getState();
    const retryThreadId = ThreadId.make("thread-retry");
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/test",
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      envMode: "worktree",
      startFromOrigin: true,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    store.setPrompt(draftId, "keep this prompt");
    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));

    store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
      threadId: retryThreadId,
      createdAt: "2026-01-01T00:01:00.000Z",
    });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      threadId: retryThreadId,
      branch: "feature/test",
      worktreePath: null,
      createdAt: "2026-01-01T00:01:00.000Z",
      envMode: "worktree",
      startFromOrigin: true,
      runtimeMode: "approval-required",
      interactionMode: "plan",
      promotedTo: null,
    });
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
      "keep this prompt",
    );
  });

  it("keeps invested composer drafts alive unmapped when remapping a project to a new draft thread", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "keep me around");

    store.setProjectDraftThreadId(projectRef, otherDraftId, { threadId: otherThreadId });

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      otherThreadId,
    );
    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.threadId).toBe(threadId);
    expect(draftByKey(draftId)?.prompt).toBe("keep me around");
  });

  it("does not clear composer drafts for existing server threads during promotion cleanup", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    store.setPrompt(threadRef, "keep me");

    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));

    expect(useComposerDraftStore.getState().getDraftThread(threadRef)).toBeNull();
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("keep me");
  });

  it("restores a failed draft without changing the fresh draft", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    const sentDraft = useComposerDraftStore.getState().getDraftSession(draftId)!;
    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));
    const freshId = DraftId.make("fresh-background-draft");
    store.setProjectDraftThreadId(projectRef, freshId, { threadId: ThreadId.make("fresh-thread") });
    store.setPrompt(freshId, "new work");
    store.setDraftThreadContext(draftId, { branch: "retry-base" });
    restoreFailedDraftThread(draftId, sentDraft, ThreadId.make("retry-thread"));
    store.setPrompt(draftId, "retry work");
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo).toBeNull();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.threadId).toBe(
      "retry-thread",
    );
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.branch).toBe("retry-base");
    expect(draftByKey(freshId)?.prompt).toBe("new work");
    expect(draftByKey(draftId)?.prompt).toBe("retry work");
  });

  it("restores a sent draft unpromoted when reloaded before its uploads finish", async () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "unsent message");
    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));
    store.clearComposerContent(draftId, sentAs(threadId, "unsent"));
    const reload = () =>
      useComposerDraftStore.persist.getOptions().merge!(
        JSON.parse(
          JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
        ),
        useComposerDraftStore.getInitialState(),
      );

    const duringUpload = reload();
    expect(duringUpload.draftThreadsByThreadKey[draftId]?.promotedTo).toBeNull();
    expect(selectSavedSends(draftId)(useComposerDraftStore.getState())[0]?.draft.prompt).toBe(
      "unsent message",
    );

    settleSavedSend(MessageId.make("unsent"));
    expect(reload().draftThreadsByThreadKey[draftId]?.promotedTo).toEqual(
      scopeThreadRef(TEST_ENVIRONMENT_ID, threadId),
    );
  });

  it("clears branch and worktree but keeps env mode when remapping a draft to another environment", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/local-only",
      worktreePath: "/tmp/local-worktree",
      envMode: "worktree",
      startFromOrigin: true,
    });

    store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), remoteProjectRef, draftId, {
      threadId,
    });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: OTHER_TEST_ENVIRONMENT_ID,
      projectId,
      branch: null,
      worktreePath: null,
      envMode: "worktree",
      startFromOrigin: true,
    });
  });

  it("clears stale upload metadata when retargeting a draft to another environment via setProjectDraftThreadId", () => {
    const store = useComposerDraftStore.getState();
    const hydratedFile: ComposerFileAttachment = {
      ...makeFile("file-cross-environment"),
      file: null,
      uploadedAttachmentId: "local-environment-upload",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    };
    const retarget = (target: typeof projectRef) => {
      store.setProjectDraftThreadId(target, draftId, { threadId });
    };

    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.addFiles(draftId, [hydratedFile]);

    retarget(otherProjectRef);
    expect(store.getComposerDraft(draftId)?.files[0]).toMatchObject({
      uploadedAttachmentId: "local-environment-upload",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    });

    retarget(remoteProjectRef);

    const file = store.getComposerDraft(draftId)?.files[0];
    expect(file).toMatchObject({
      id: hydratedFile.id,
      file: null,
    });
    expect(file?.uploadedAttachmentId).toBeUndefined();
    expect(file?.uploadEnvironmentId).toBeUndefined();
    expect(file && composerFileNeedsReattach(file)).toBe(true);
  });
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
  const thread: OrchestrationV2ThreadShell = {
    ...makeThreadProjectionFixture().thread,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
  };
  const initialSnapshot: OrchestrationV2ShellSnapshot = {
    schemaVersion: 1,
    snapshotSequence: 0,
    projects: [],
    archivedThreads: [],
    threads: [
      { ...thread, id: threadId },
      { ...thread, id: selectedThreadId },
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
  // A pick sent to the thread: shown over the durable snapshot until it settles.
  const inFlightPickAtom = Atom.make<ModelSelection | null>(null);
  const visibleSnapshotAtom = Atom.make((get) => {
    const snapshot = get(snapshotAtom);
    const pick = get(inFlightPickAtom);
    if (!snapshot || !pick) return snapshot;
    return {
      ...snapshot,
      threads: snapshot.threads.map((candidate) =>
        candidate.id === threadId ? { ...candidate, modelSelection: pick } : candidate,
      ),
    };
  });
  const pendingThreadIdsAtom = Atom.map(
    inFlightPickAtom,
    (pick): ReadonlySet<ThreadId> => new Set(pick ? [threadId] : []),
  );
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    connectionPhaseAtom: () => Atom.make("connected" as const),
    snapshotAtom: () => visibleSnapshotAtom,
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
      pendingThreadIdsAtom: () => pendingThreadIdsAtom,
    }),
  );
  flush();
  return {
    flush,
    showInFlightPick(pick: ModelSelection | null) {
      registry.set(inFlightPickAtom, pick);
      flush();
    },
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

type PromotionShell = NonNullable<
  Parameters<typeof resolveDraftPromotionNavigationTarget>[0]["serverThread"]
>;

function draftPromotionHarness() {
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
  const threadRefsAtom = Atom.make<ReadonlyArray<ScopedThreadRef>>([]);
  const shellAtoms = new Map<string, Atom.Writable<PromotionShell | null>>();
  const shellAtom = (ref: ScopedThreadRef) => {
    const key = scopedThreadKey(ref);
    let atom = shellAtoms.get(key);
    if (!atom) {
      atom = Atom.make<PromotionShell | null>(null);
      shellAtoms.set(key, atom);
    }
    return atom;
  };
  onTestFinished(
    subscribeDraftThreadPromotion({ registry, threadRefsAtom, threadShellAtom: shellAtom }),
  );
  flush();
  return {
    flush,
    arrive(ref: ScopedThreadRef, shell: PromotionShell | null = null) {
      registry.set(shellAtom(ref), shell);
      registry.set(threadRefsAtom, [...registry.get(threadRefsAtom), ref]);
      flush();
    },
    updateShell(ref: ScopedThreadRef, shell: PromotionShell) {
      registry.set(shellAtom(ref), shell);
      flush();
    },
  };
}

it("takes an unsent draft along when its thread moves to another machine", async () => {
  resetComposerDraftStore();
  const here = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("thread-moving"));
  const there = scopeThreadRef(EnvironmentId.make("environment-there"), ThreadId.make("moved"));
  type Shell = Pick<EnvironmentThreadShell, "handoff">;
  const move = { handoffId: "handoff", environmentId: there.environmentId, label: "There" };
  const shellAtom = Atom.make<Shell | null>({ handoff: { ...move, state: "departing" } });
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      task();
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  onTestFinished(
    subscribeMovedComposerDrafts({
      registry,
      threadRefsAtom: Atom.make<ReadonlyArray<ScopedThreadRef>>([here]),
      threadShellAtom: () => shellAtom,
      catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }),
    }),
  );
  const store = useComposerDraftStore.getState();
  store.setPrompt(here, "Half-written message");
  const preparing = {
    id: "preparing",
    name: "shot.png",
    file: new File(["image"], "shot.png", { type: "image/png" }),
    hidden: false,
  };
  addPreparingComposerImages(composerTargetKey(here), [preparing]);
  expect(store.getComposerDraft(here)?.prompt).toBe("Half-written message");

  registry.set(shellAtom, {
    handoff: { ...move, state: "departed", threadId: there.threadId },
  });

  expect(store.getComposerDraft(there)?.prompt).toBe("Half-written message");
  expect(store.getComposerDraft(here)).toBeNull();
  // The placeholder follows in a microtask, after any finished image has joined.
  await Promise.resolve();
  expect(getPreparingComposerImages(composerTargetKey(here))).toEqual([]);
  expect(getPreparingComposerImages(composerTargetKey(there))).toEqual([preparing]);
});

describe("composerDraftStore draft promotion", () => {
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, ProjectId.make("project-promotion"));
  const draftId = DraftId.make("draft-promotion");
  const threadId = ThreadId.make("thread-promotion");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const preparingRun = {
    runId: RunId.make("run-promotion"),
    status: "preparing" as const,
    requestedAt: "2026-03-29T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    assistantMessageId: null,
  };

  beforeEach(resetComposerDraftStore);

  it("stays on the draft until the server owns the send", () => {
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef: threadRef,
        serverThread: { latestRun: preparingRun, latestUserMessageAt: null },
        backgroundSubmissionPending: false,
      }),
    ).toBeNull();
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef: threadRef,
        serverThread: { latestRun: null, latestUserMessageAt: null },
        backgroundSubmissionPending: false,
      }),
    ).toBeNull();
    const persisted = { latestRun: preparingRun, latestUserMessageAt: "2026-03-29T00:00:00.000Z" };
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef: threadRef,
        serverThread: persisted,
        backgroundSubmissionPending: false,
      }),
    ).toBe(threadRef);
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef: threadRef,
        serverThread: persisted,
        backgroundSubmissionPending: true,
      }),
    ).toBeNull();
  });

  it("marks a draft promoting when its reserved thread arrives, then finalizes into it", async () => {
    const h = draftPromotionHarness();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "typed during setup");
    h.flush();
    expect(store.getDraftSession(draftId)?.promotedTo).toBeNull();

    h.arrive(threadRef, { latestRun: preparingRun, latestUserMessageAt: null });
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo).toEqual(
      threadRef,
    );

    h.updateShell(threadRef, {
      latestRun: preparingRun,
      latestUserMessageAt: "2026-03-29T00:00:00.000Z",
    });
    await waitForDraftHeroTransition();

    const state = useComposerDraftStore.getState();
    expect(state.getDraftSession(draftId)).toBeNull();
    expect(state.getPromotedDraftRedirect(draftId)).toEqual(threadRef);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("typed during setup");
  });

  it("holds a background submission on its draft until the send settles", async () => {
    const h = draftPromotionHarness();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    beginBackgroundDraftSubmissionByRef(threadRef);
    h.arrive(threadRef, {
      latestRun: preparingRun,
      latestUserMessageAt: "2026-03-29T00:00:00.000Z",
    });
    await waitForDraftHeroTransition();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo).toEqual(
      threadRef,
    );

    clearBackgroundDraftSubmissionByRef(threadRef);
    h.flush();
    await waitForDraftHeroTransition();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBeNull();
  });

  it("does not finalize a draft whose send failed and was restored", async () => {
    const h = draftPromotionHarness();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    const sent = useComposerDraftStore.getState().getDraftSession(draftId)!;
    h.arrive(threadRef, {
      latestRun: { ...preparingRun, status: "failed" as const },
      latestUserMessageAt: null,
    });
    restoreFailedDraftThread(draftId, sent, ThreadId.make("retry-thread"));
    h.flush();
    await waitForDraftHeroTransition();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.threadId).toBe(
      "retry-thread",
    );
  });
});

describe("composerDraftStore modelSelection", () => {
  const threadId = ThreadId.make("thread-model-options");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("retains a pick matching cached state until the live shell confirms it", () => {
    const h = modelReconciliationHarness(TEST_ENVIRONMENT_ID, threadId, "cached");
    const pick = h.model();
    useComposerDraftStore.getState().setModelSelection(threadRef, pick, { explicit: true });
    h.flush();
    const before = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(before?.modelSelectionByProvider[pick.instanceId]).toEqual(pick);

    for (const status of ["empty", "synchronizing", "cached"] as const) {
      h.setStatus(status);
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    }
    h.update({ modelSelection: { ...pick, model: "remote-model" } }, "live");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    h.update({ modelSelection: pick }, "synchronizing");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    h.setStatus("live");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
  });

  it.each(["consecutive model", "consecutive options", "returning model"] as const)(
    "releases only the latest accepted pick after %s picks",
    (kind) => {
      const store = useComposerDraftStore.getState();
      store.setPrompt(threadRef, "keep this follow-up");
      const select = () => {
        if (kind === "consecutive options") {
          store.setProviderModelOptions(
            threadRef,
            CODEX_DRIVER,
            toSelections({ reasoningEffort: "high" }),
            { instanceId: CODEX_INSTANCE, model: "gpt-5.5" },
          );
        } else {
          store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.5"), {
            explicit: true,
          });
        }
      };
      select();
      const first = draftFor(threadId, TEST_ENVIRONMENT_ID)!.modelSelectionByProvider[
        CODEX_INSTANCE
      ]!;
      if (kind === "returning model") {
        store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"), {
          explicit: true,
        });
      }
      select();
      const latest = draftFor(threadId, TEST_ENVIRONMENT_ID)!;

      store.releaseModelSelection(threadRef, first);
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBe(latest);
      store.releaseModelSelection(threadRef, latest.modelSelectionByProvider[CODEX_INSTANCE]!);
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionExplicit).toBeUndefined();
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider).toEqual({});
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("keep this follow-up");
    },
  );

  it("releases an inactive thread pick only after its queued model becomes durable", () => {
    const store = useComposerDraftStore.getState();
    const pick = modelSelection(CODEX_DRIVER, "gpt-5.5", { fastMode: false });
    store.setPrompt(threadRef, "keep this unsent follow-up");
    store.addImage(threadRef, makeImage({ id: "image", previewUrl: "blob:keep-image" }));
    store.setTerminalContexts(threadRef, [makeTerminalContext({ id: "terminal" })]);
    store.setRuntimeMode(threadRef, "approval-required");
    store.setInteractionMode(threadRef, "plan");
    store.setModelSelection(threadRef, pick, { explicit: true });
    const before = draftFor(threadId, TEST_ENVIRONMENT_ID)!;
    const remoteRef = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId);
    store.setModelSelection(remoteRef, pick, { explicit: true });
    const remoteBefore = draftFor(threadId, OTHER_TEST_ENVIRONMENT_ID);
    const h = modelReconciliationHarness(TEST_ENVIRONMENT_ID, threadId);

    h.update({ status: "queued" });
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    h.update({ status: "running", modelSelection: modelSelection(CODEX_DRIVER, "gpt-5.5") });
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual({
      ...before,
      activeProvider: null,
      modelSelectionByProvider: {},
      modelSelectionExplicit: undefined,
    });
    expect(draftFor(threadId, OTHER_TEST_ENVIRONMENT_ID)).toEqual(remoteBefore);

    const remoteModel = DEFAULT_MODEL_BY_PROVIDER[CLAUDE_AGENT_DRIVER]!;
    h.update({ modelSelection: modelSelection(CLAUDE_AGENT_DRIVER, remoteModel) });
    const effective = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: draftFor(threadId, TEST_ENVIRONMENT_ID),
      providers: [
        {
          instanceId: CLAUDE_AGENT_INSTANCE,
          driver: CLAUDE_AGENT_DRIVER,
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [{ slug: remoteModel, name: remoteModel, isCustom: false, capabilities: {} }],
          slashCommands: [],
          skills: [],
        },
      ],
      selectedProvider: CLAUDE_AGENT_DRIVER,
      selectedInstanceId: CLAUDE_AGENT_INSTANCE,
      threadModelSelection: h.model(),
      projectModelSelection: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
    });
    expect(effective.selectedModel).toBe(remoteModel);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider).toEqual({});
  });

  it("replaces only the targeted provider options on the current model selection", () => {
    const store = useComposerDraftStore.getState();

    store.setModelSelection(
      threadRef,
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        effort: "max",
        fastMode: true,
      }),
    );
    store.setStickyModelSelection(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        effort: "max",
        fastMode: true,
      }),
    );

    store.setProviderModelOptions(
      threadRef,
      CLAUDE_AGENT_DRIVER,
      toSelections({ thinking: false }),
      {
        persistSticky: true,
      },
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
  });

  describe("seeded draft model on a started thread", () => {
    const providers: ReadonlyArray<ServerProvider> = [
      {
        instanceId: CODEX_INSTANCE,
        driver: CODEX_DRIVER,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: ["gpt-5.4", "gpt-5.3-codex"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: {},
        })),
        slashCommands: [],
        skills: [],
      },
    ];
    const threadSelection = modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
      reasoningEffort: "low",
    });
    const effective = (threadStarted: boolean, baseSelection = threadSelection) => {
      const state = deriveEffectiveComposerModelState({
        draft: useComposerDraftStore.getState().getComposerDraft(threadRef),
        threadStarted,
        providers,
        selectedProvider: CODEX_DRIVER,
        selectedInstanceId: CODEX_INSTANCE,
        threadModelSelection: baseSelection,
        projectModelSelection: null,
        settings: DEFAULT_UNIFIED_SETTINGS,
      });
      return {
        model: state.selectedModel,
        options: state.modelOptions?.[CODEX_INSTANCE] ?? [],
      };
    };

    it("applies the seed only until the thread starts, then only an explicit pick wins", () => {
      const store = useComposerDraftStore.getState();
      store.setModelSelection(
        threadRef,
        modelSelection(CODEX_DRIVER, "gpt-5.4", { reasoningEffort: "high" }),
      );

      expect(effective(false)).toEqual({
        model: "gpt-5.4",
        options: toSelections({ reasoningEffort: "high" }),
      });
      expect(effective(true)).toEqual({
        model: "gpt-5.3-codex",
        options: toSelections({ reasoningEffort: "low" }),
      });

      store.setModelSelection(
        threadRef,
        modelSelection(CODEX_DRIVER, "gpt-5.4", { reasoningEffort: "high" }),
        { explicit: true },
      );
      expect(effective(true)).toEqual({
        model: "gpt-5.4",
        options: toSelections({ reasoningEffort: "high" }),
      });
    });

    it("keeps the thread's model when traits change over a seed", () => {
      const store = useComposerDraftStore.getState();
      store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"));
      store.setProviderModelOptions(
        threadRef,
        CODEX_DRIVER,
        toSelections({ reasoningEffort: "high" }),
        { instanceId: CODEX_INSTANCE, model: "gpt-5.3-codex" },
      );

      expect(effective(true)).toEqual({
        model: "gpt-5.3-codex",
        options: toSelections({ reasoningEffort: "high" }),
      });
    });
  });
});

describe("composerDraftStore per-model sticky options", () => {
  const threadId = ThreadId.make("thread-per-model-options");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("remembers sticky options per model and restores them on model switch", () => {
    const store = useComposerDraftStore.getState();

    store.setProviderModelOptions(
      threadRef,
      CODEX_DRIVER,
      toSelections({ reasoningEffort: "xhigh" }),
      { instanceId: CODEX_INSTANCE, model: "gpt-5.3-codex", persistSticky: true },
    );
    store.setProviderModelOptions(
      threadRef,
      CODEX_DRIVER,
      toSelections({ reasoningEffort: "high" }),
      { instanceId: CODEX_INSTANCE, model: "gpt-5.4", persistSticky: true },
    );

    expect(useComposerDraftStore.getState().stickyOptionsByModelByProvider[CODEX_INSTANCE]).toEqual(
      {
        "gpt-5.3-codex": toSelections({ reasoningEffort: "xhigh" }),
        "gpt-5.4": toSelections({ reasoningEffort: "high" }),
      },
    );
  });
});

describe("composerDraftStore sticky composer settings", () => {
  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("applies sticky activeProvider to new drafts", () => {
    const store = useComposerDraftStore.getState();
    const threadId = ThreadId.make("thread-sticky-active-provider");
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

    store.setStickyModelSelection(modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6"));
    store.applyStickyState(threadRef);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toMatchObject({
      modelSelectionByProvider: {
        claudeAgent: modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6"),
      },
      activeProvider: "claudeAgent",
    });
  });
});

describe("composerDraftStore model seed migration", () => {
  const staleDraftId = DraftId.make("draft-legacy-stale-model");
  const explicitDraftId = DraftId.make("draft-legacy-explicit-model");
  const typedDraftId = DraftId.make("draft-legacy-typed-model");
  const staleThreadId = ThreadId.make("thread-legacy-stale-model");
  const explicitThreadId = ThreadId.make("thread-legacy-explicit-model");
  const typedThreadId = ThreadId.make("thread-legacy-typed-model");
  const serverThreadId = ThreadId.make("thread-server-model");
  const serverThreadKey = scopedThreadKey(scopeThreadRef(TEST_ENVIRONMENT_ID, serverThreadId));
  const projectId = ProjectId.make("project-model-migration");
  const logicalProjectKey = `${TEST_ENVIRONMENT_ID}:/tmp/project-model-migration`;

  const draftThread = (threadId: ThreadId) => ({
    threadId,
    environmentId: TEST_ENVIRONMENT_ID,
    projectId,
    logicalProjectKey,
    createdAt: "2026-08-01T00:00:00.000Z",
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    envMode: "local",
    startFromOrigin: false,
    promotedTo: null,
  });

  beforeEach(async () => {
    resetComposerDraftStore();
    await useComposerDraftStore.persist.clearStorage();
  });

  afterEach(async () => {
    await useComposerDraftStore.persist.clearStorage();
  });

  it("strips seeded models only from empty draft sessions when upgrading storage", async () => {
    rs.useFakeTimers();
    try {
      const staleSelection = modelSelection(CODEX_DRIVER, "gpt-5.4");
      const stickySelection = modelSelection(CODEX_DRIVER, "gpt-5.6-terra", {
        reasoningEffort: "xhigh",
      });
      const storage = useComposerDraftStore.persist.getOptions().storage;
      expect(storage).toBeDefined();
      storage?.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
        version: 8,
        state: {
          draftsByThreadKey: {
            [staleDraftId]: {
              prompt: "",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
              runtimeMode: "approval-required",
            },
            [typedDraftId]: {
              prompt: "keep this prompt",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
            },
            [explicitDraftId]: {
              prompt: "",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
              modelSelectionExplicit: true,
            },
            [serverThreadKey]: {
              prompt: "",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
            },
          },
          draftThreadsByThreadKey: {
            [staleDraftId]: draftThread(staleThreadId),
            [explicitDraftId]: draftThread(explicitThreadId),
            [typedDraftId]: draftThread(typedThreadId),
          },
          logicalProjectDraftThreadKeyByLogicalProjectKey: {
            [logicalProjectKey]: staleDraftId,
          },
          stickyModelSelectionByProvider: { [CODEX_INSTANCE]: stickySelection },
          stickyActiveProvider: CODEX_INSTANCE,
        },
      } as never);
      await rs.advanceTimersByTimeAsync(300);

      await useComposerDraftStore.persist.rehydrate();

      expect(draftByKey(staleDraftId)).toMatchObject({
        modelSelectionByProvider: {},
        activeProvider: null,
        runtimeMode: "approval-required",
      });
      expect(draftByKey(typedDraftId)).toMatchObject({
        prompt: "keep this prompt",
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
      });
      expect(draftByKey(explicitDraftId)).toMatchObject({
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
        modelSelectionExplicit: true,
      });
      expect(draftByKey(serverThreadKey)).toMatchObject({
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
      });
      expect(useComposerDraftStore.getState().draftThreadsByThreadKey[staleDraftId]).toMatchObject({
        environmentId: TEST_ENVIRONMENT_ID,
        projectId,
        logicalProjectKey,
      });
      expect(useComposerDraftStore.getState()).toMatchObject({
        stickyModelSelectionByProvider: { [CODEX_INSTANCE]: stickySelection },
        stickyActiveProvider: CODEX_INSTANCE,
      });
    } finally {
      rs.useRealTimers();
    }
  });
});

function createMockStorage() {
  const store = new Map<string, string>();
  return {
    getItem: rs.fn((name: string) => store.get(name) ?? null),
    setItem: rs.fn((name: string, value: string) => {
      store.set(name, value);
    }),
    removeItem: rs.fn((name: string) => {
      store.delete(name);
    }),
  };
}

describe("createDeferredStorage", () => {
  const serialize = rs.fn((value: string) => `s:${value}`);

  beforeEach(() => {
    rs.useFakeTimers();
    serialize.mockClear();
  });

  afterEach(() => {
    rs.useRealTimers();
  });

  it("flush serializes and writes the pending value immediately", () => {
    const base = createMockStorage();
    const storage = createDeferredStorage(base, serialize);

    storage.setItem("key", "v1");
    expect(base.setItem).not.toHaveBeenCalled();

    storage.flush();
    expect(base.setItem).toHaveBeenCalledWith("key", "s:v1");

    rs.advanceTimersByTime(300);
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(base.setItem).toHaveBeenCalledTimes(1);
  });
});

describe("composerDraftStore inline context references", () => {
  const threadId = ThreadId.make("thread-inline-context");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const reviewComment = {
    id: "rc-1",
    sectionId: "file:a/b.ts",
    sectionTitle: "File comment",
    filePath: "a/b.ts",
    startIndex: 3,
    endIndex: 3,
    rangeLabel: "L4",
    text: "Why?",
    diff: "const x = 1;",
  };
  const reviewLink = "[b.ts L4](t3-context://v1/review-comment/review-comment_rc-1)";

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("appends a link when a review comment is added and strips it on removal", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "look");
    store.addReviewComment(threadRef, reviewComment);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(`look ${reviewLink} `);
    store.addReviewComment(threadRef, { ...reviewComment, text: "edited" });
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(`look ${reviewLink} `);
    store.removeReviewComment(threadRef, "rc-1");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("look");

    store.setPrompt(threadRef, "```ts\nconst x = 1;\n```");
    store.addReviewComment(threadRef, reviewComment);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(
      `\`\`\`ts\nconst x = 1;\n\`\`\`\n${reviewLink} `,
    );
    store.removeReviewComment(threadRef, "rc-1");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("```ts\nconst x = 1;\n```");
  });
});

describe("composerDraftStore attachment references", () => {
  const threadId = ThreadId.make("thread-attachment-refs");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const fileLink = "[notes.txt](t3-context://v1/file/file_file-1)";
  const imageLink = "[shot.png](t3-context://v1/image/image_img-1)";

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("strips references when an image or file is removed", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, `see ${imageLink} and ${fileLink} ok`);
    store.addImages(threadRef, [
      makeImage({ id: "img-1", previewUrl: "blob:img-1", name: "shot.png" }),
    ]);
    store.addFiles(threadRef, [
      {
        type: "file",
        id: "file-1",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 3,
        file: null,
        uploadedAttachmentId: "pending-1",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      },
    ]);
    store.removeImage(threadRef, "img-1");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(`see and ${fileLink} ok`);
    store.removeFile(threadRef, "file-1");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("see and ok");
  });
});

describe("composerDraftStore checkout pull request", () => {
  const projectId = ProjectId.make("project-checkout");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, projectId);
  const threadId = ThreadId.make("thread-checkout");
  const draftId = DraftId.make("draft-checkout");
  const url = "https://github.com/acme/widgets/pull/42";
  const checkout = { url, branch: "feature/pr-42" };

  beforeEach(() => {
    resetComposerDraftStore();
  });

  const store = () => useComposerDraftStore.getState();
  const toLink = () => checkoutPullRequestUrlToLink(store().getDraftSession(draftId));

  function draftOnMain() {
    store().setProjectDraftThreadId(projectRef, draftId, { threadId, branch: "main" });
  }

  // GitActionsControl's live branch sync writes the git status branch onto the draft. The status
  // refresh after a checkout is forked server-side, so the prepare response lands first and the
  // sync replays the stale pre-checkout branch before the fresh status corrects it.
  function liveBranchSync(branch: string) {
    store().setDraftThreadContext(draftId, {
      branch,
      worktreePath: null,
      environmentSelection: "manual",
    });
  }

  it("still links after a local checkout the live branch sync briefly reverts", () => {
    draftOnMain();
    store().setDraftThreadContext(draftId, {
      branch: checkout.branch,
      worktreePath: null,
      envMode: "local",
      checkoutPullRequest: checkout,
    });
    liveBranchSync("main");
    liveBranchSync(checkout.branch);

    expect(toLink()).toBe(url);
  });

  it("does not link once the draft has moved to another branch", () => {
    draftOnMain();
    store().setDraftThreadContext(draftId, {
      branch: checkout.branch,
      checkoutPullRequest: checkout,
    });
    liveBranchSync("main");

    expect(toLink()).toBeNull();
  });
});
