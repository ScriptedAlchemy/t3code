import * as NodeModule from "node:module" with { rstest: "importActual" };
import { sourceGT, sourceMessages } from "../i18n/testing.ts";
import * as effect2 from "effect" with { rstest: "importActual" };
import * as queuedEditDraftKey from "./queued-edit-draft-key" with { rstest: "importActual" };
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };
import * as atomRegistry from "./atom-registry" with { rstest: "importActual" };
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  v2Now,
  v2Projection,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import type { DraftComposerImageAttachment } from "../lib/composerImages";
import type { QueuedRunEdit } from "./queued-run-edit";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { sendApprovalFeedback } from "@t3tools/client-runtime/state/thread-requests";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";

const state = rs.hoisted(() => ({
  grantedEnvironments: new Set<string>(),
  connectionState: "connected",
  draft: {
    text: "Keep my draft",
    attachments: [] as DraftComposerImageAttachment[],
    context: undefined as OrchestrationMessageContext | undefined,
    modelSelection: undefined as ModelSelection | undefined,
    runtimeMode: undefined as RuntimeMode | undefined,
    interactionMode: undefined as ProviderInteractionMode | undefined,
  },
  serverConfig: null as ServerConfig | null,
  projection: null as OrchestrationV2ThreadProjection | null,
  pendingRequests: { approvals: [], userInputs: [] } as PendingThreadRequests,
  enqueue: rs.fn(async () => undefined),
  queuedEdit: null as QueuedRunEdit | null,
  editQueuedRun: rs.fn(),
  freshPending: false,
  compactModel: null as string | null,
  compactDueAt: "",
  setFreshPending: rs.fn(),
  clearDraft: rs.fn(),
  appendAttachments: rs.fn(),
  mergeDraft: rs.fn(),
  fileHolds: [] as string[],
  questionDrafts: {} as Record<
    string,
    { text: string; attachments: DraftComposerImageAttachment[] }
  >,
  approve: rs.fn(),
  answer: rs.fn(),
  dismiss: rs.fn(),
  feedback: rs.fn(),
  updateSettings: rs.fn(),
  question: {
    id: "language",
    header: "Language",
    question: "Which language?",
    options: [{ label: "TypeScript", description: "Use the existing code" }],
    multiSelect: false,
  },
  thread: {
    id: "thread",
    environmentId: "secondary",
    lineage: { rootThreadId: "thread", parentThreadId: null, relationshipToParent: null },
    projectId: "project",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    latestRun: null as unknown,
  },
}));

rs.mock("./atom-registry", () => atomRegistry);
rs.mock("react", () => ({
  useCallback: <A>(callback: A) => callback,
  useEffect: () => {},
  useLayoutEffect: () => {},
  useRef: <A>(current: A) => ({ current }),
  useMemo: <A>(factory: () => A) => factory(),
  useState: <A>(initial: A | (() => A)) => [
    typeof initial === "function" ? (initial as () => A)() : initial,
    rs.fn(),
  ],
}));
rs.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
rs.mock("gt-react-native", () => {
  const gt: typeof import("gt-react-native/testing") = NodeModule.createRequire(import.meta.url)(
    "gt-react-native/testing",
  );
  // The testing entry renders the English source with no provider and no React.
  return {
    ...gt,
    useGT: () => sourceGT,
    useLocale: () => "en",
    useMessages: () => sourceMessages,
  };
});
rs.mock("@t3tools/client-runtime/state/context-window", () => ({
  ...actualT3toolsClientRuntimeStateContextWindow,
  compactBeforeSendTokens: (input: { readonly selection: ModelSelection; readonly now: string }) =>
    input.selection.model === state.compactModel && input.now >= state.compactDueAt
      ? 248_000
      : null,
}));
rs.mock("../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
rs.mock("../lib/attachmentUpload", () => {
  const { Effect } = effect2;
  return {
    prepareTurnAttachments: rs.fn(
      (input: { readonly attachments: ReadonlyArray<{ readonly id: string }> }) =>
        Effect.succeed({
          status: "ready",
          attachments: input.attachments.map((attachment) => ({
            type: "image",
            id: `uploaded-${attachment.id}`,
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 1,
          })),
        }),
    ),
  };
});
rs.mock("../lib/uuid", () => ({ uuidv4: () => "uuid" }));
rs.mock("../lib/composerAttachmentPreviewRetention", () => ({
  registerComposerAttachmentUnusedHandler: () => {},
  retainComposerAttachmentFileForPreview: (attachment: { readonly fileUri: string }) => {
    state.fileHolds.push(attachment.fileUri);
    return () => {
      state.fileHolds.splice(state.fileHolds.indexOf(attachment.fileUri), 1);
    };
  },
}));
rs.mock("./queued-run-edit", () => ({
  ...queuedEditDraftKey,
  useQueuedRunEdit: () => null,
  getQueuedRunEdit: () => state.queuedEdit,
  keptQueuedEditAttachments: () => [],
  startQueuedRunEditSave: () => () => true,
  resolveQueuedEditPayload: () => ({ attachments: [] }),
}));
rs.mock("./preferences", () => {
  const { Atom, AsyncResult } = effectReactivity;
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})) };
});
rs.mock("react-native", () => ({ Alert: { alert: rs.fn() } }));
rs.mock("@effect/atom-react", () => {
  const { appAtomRegistry } = atomRegistry;
  return { useAtomValue: <A>(atom: Atom.Atom<A>) => appAtomRegistry.get(atom) };
});
rs.mock("./entities", () => ({ useEnvironmentServerConfig: () => null }));
rs.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
rs.mock("./query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));
rs.mock("./session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.grantedEnvironments.has(environmentId),
}));
rs.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: state.thread,
    selectedThreadCreation: null,
    selectedEnvironmentRuntime: {
      connectionState: state.connectionState,
      serverConfig: state.serverConfig,
    },
  }),
}));
rs.mock("./use-thread-detail", () => ({
  useSelectedThreadProjection: () =>
    state.projection === null ? null : { projection: state.projection },
  useSelectedThreadOutline: () =>
    state.projection === null ? null : { projection: state.projection },
  useQuietThreadStructure: (ref: unknown) =>
    ref === null || state.projection === null ? null : { projection: state.projection },
  useQuietVisibleTurnItems: () => [],
  useThreadStructureValue: <A>(ref: unknown, select: (structure: unknown) => A) =>
    select(ref === null ? null : state.projection),
  useQuietVisibleTurnItemsValue: <A>(_ref: unknown, select: (rows: ReadonlyArray<never>) => A) =>
    select([]),
  useSelectedThreadPendingRequests: () => state.pendingRequests,
}));
rs.mock("./use-atom-command", () => ({ useAtomCommand: <A>(command: A) => command }));
rs.mock("./threads", () => {
  const { Atom } = effectReactivity;
  return {
    environmentThreadDetails: {
      queueWorkflowAtom: () => Atom.make(null),
      checkpointSummariesAtom: () => Atom.make([]),
      sequenceAtom: () => Atom.make(0),
      pendingRequestsAtom: () => Atom.make(state.pendingRequests),
    },
    threadEnvironment: {
      respondToApproval: state.approve,
      respondToUserInput: state.answer,
      dismissUserInput: state.dismiss,
      uploadFeedback: state.feedback,
      editQueuedRun: state.editQueuedRun,
    },
  };
});
rs.mock("./use-thread-outbox", () => {
  const { Atom } = effectReactivity;
  return { dispatchingQueuedMessageIdsAtom: Atom.make({}), useThreadOutboxMessages: () => ({}) };
});
rs.mock("./thread-outbox", () => ({ enqueueThreadOutboxMessage: state.enqueue }));
rs.mock("./composer-attachment-uploads", () => {
  const { Atom } = effectReactivity;
  return {
    composerAttachmentUploadsAtom: Atom.make({}),
    composerAttachmentUploadBlockReason: () => null,
    composerAttachmentsStillUploading: () => false,
    uploadComposerAttachmentShared: rs.fn(),
  };
});
rs.mock("./use-composer-drafts", () => {
  const {
    composerDraftsAtom,
    useComposerDraftSettings,
    sideMessageRuntimeMode,
    resolveComposerDraftSettings,
  } = actualUseComposerDrafts;
  const { Atom } = effectReactivity;
  return {
    composerDraftsAtom,
    sideMessageRuntimeMode,
    resolveComposerDraftSettings,
    composerContextImportsAtom: Atom.make({}),
    getComposerDraftSnapshot: () => state.draft,
    isFreshSessionPending: () => state.freshPending,
    setFreshSessionPending: state.setFreshPending,
    clearComposerDraftContent: state.clearDraft,
    clearComposerDraft: state.clearDraft,
    flushComposerDrafts: async () => {},
    setComposerDraftText: (_key: string, text: string) => {
      state.draft.text = text;
    },
    updateComposerDraftSettings: state.updateSettings,
    ensureComposerDraftsLoaded: () => {},
    scheduleUnusedComposerAttachmentCleanup: () => {},
    appendComposerDraftAttachments: state.appendAttachments,
    appendComposerDraftText: rs.fn(),
    mergeComposerDraftContent: state.mergeDraft,
    saveSideMessage: async () => {
      state.clearDraft();
      return true;
    },
    settleSentSideMessage: () => {},
    removeComposerDraftAttachment: rs.fn(),
    useComposerDraft: () => state.draft,
    useComposerDraftSettings,
    questionAttachmentDraftsAtom: () => Atom.make(state.questionDrafts),
  };
});
rs.mock("../lib/composerImages", () => ({
  isFileBackedComposerAttachment: (attachment: { readonly fileUri?: string }) =>
    attachment.fileUri !== undefined,
  convertPastedImagesToAttachments: rs.fn(),
  pickComposerFiles: rs.fn(),
  pickComposerMedia: rs.fn(),
}));
rs.mock("../lib/commandMetadata", () => ({
  makeQueuedMessageMetadata: () => ({
    messageId: "message",
    commandId: "command",
    createdAt: "2026-09-05T00:00:00.000Z",
  }),
}));
rs.mock("../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: rs.fn() }));
rs.mock("./use-remote-environment-registry", () => ({ setPendingConnectionError: rs.fn() }));

import { Alert } from "react-native";
import { useThreadComposerState } from "./use-thread-composer-state";
import { useSelectedThreadRequests } from "./use-selected-thread-requests";
import { appAtomRegistry } from "./atom-registry";
import {
  questionAttachmentDraftKey,
  questionAttachmentPreparationAtom,
} from "./question-attachments";
import { appendComposerDraftText, composerDraftsAtom } from "./use-composer-drafts";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import * as actualT3toolsClientRuntimeStateContextWindow from "@t3tools/client-runtime/state/context-window" with {
  rstest: "importActual",
};
import * as actualUseComposerDrafts from "./use-composer-drafts" with { rstest: "importActual" };

const NO_SIDE_CHATS = { startSideChat: async () => false };

beforeEach(() => {
  state.queuedEdit = null;
  state.grantedEnvironments = new Set(["primary"]);
  state.connectionState = "connected";
  state.draft = {
    text: "Keep my draft",
    attachments: [],
    context: undefined,
    modelSelection: undefined,
    runtimeMode: undefined,
    interactionMode: undefined,
  };
  appAtomRegistry.set(composerDraftsAtom, {});
  state.thread.runtimeMode = "full-access";
  state.thread.interactionMode = "default";
  state.freshPending = false;
  state.questionDrafts = {};
  state.compactModel = null;
  state.compactDueAt = "";
  state.thread.latestRun = null;
  state.projection = null;
  state.serverConfig = {
    providers: [{ instanceId: "codex", driver: "codex", enabled: true, models: [] }],
    environment: { capabilities: {} },
  } as unknown as ServerConfig;
  state.pendingRequests = {
    approvals: [
      {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        createdAt: "2026-09-05T00:00:00.000Z",
        responseCapability: "live",
      },
    ],
    userInputs: [],
  };
  rs.clearAllMocks();
  state.approve.mockResolvedValue(AsyncResult.success(undefined));
  state.answer.mockResolvedValue(AsyncResult.success(undefined));
  state.dismiss.mockResolvedValue(AsyncResult.success(undefined));
  state.feedback.mockResolvedValue(AsyncResult.success({ feedbackId: "feedback" }));
});

describe("mobile task permissions", () => {
  it.each([
    ["full-access", "approval-required"],
    ["approval-required", "full-access"],
  ] as const)(
    "sending a side question never answers a pending approval (thread %s, saved %s)",
    async (threadMode, savedMode) => {
      state.grantedEnvironments.add("secondary");
      state.thread.runtimeMode = threadMode;
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.5",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const text = "typed later\n\n/side q";
      const side = {
        commandId: CommandId.make("command"),
        forkCommandId: CommandId.make("fork"),
        targetThreadId: ThreadId.make("side"),
        messageId: MessageId.make("user"),
        status: "shown",
        draft: {
          text: "/side q",
          attachments: [],
          modelSelection,
          runtimeMode: savedMode,
          interactionMode: "plan",
        },
      } as const;
      Object.assign(state.draft, { text, sentSideMessages: [side] });
      appAtomRegistry.set(composerDraftsAtom, { "secondary:thread": state.draft });
      const composer = useThreadComposerState(NO_SIDE_CHATS);
      const shown = { modelSelection, interactionMode: "plan", runtimeMode: "approval-required" };
      expect(composer).toMatchObject(shown);
      const beforeDispatch = rs.fn(async () => true);
      expect(await composer.onSendMessage(undefined, beforeDispatch)).toBeNull();
      expect(beforeDispatch).not.toHaveBeenCalled();
      expect(state.approve).not.toHaveBeenCalled();
      expect(state.enqueue).not.toHaveBeenCalled();
      expect(state.clearDraft).not.toHaveBeenCalled();
    },
  );

  it("uses the shown provider for the plan toggle and notices a permission-only return", () => {
    const modelSelection = { instanceId: ProviderInstanceId.make("other"), model: "other" };
    state.serverConfig = {
      ...state.serverConfig,
      providers: [
        ...state.serverConfig!.providers,
        {
          instanceId: modelSelection.instanceId,
          driver: "codex",
          showInteractionModeToggle: false,
          models: [],
        },
      ],
    } as unknown as ServerConfig;
    state.draft.modelSelection = modelSelection;
    appAtomRegistry.set(composerDraftsAtom, { "secondary:thread": state.draft });
    expect(useThreadComposerState(NO_SIDE_CHATS).runtimeMode).toBe("full-access");
    const returned = {
      ...state.draft,
      modelSelection: undefined,
      text: "/side q",
      sentSideMessages: [
        {
          commandId: CommandId.make("command"),
          forkCommandId: CommandId.make("fork"),
          targetThreadId: ThreadId.make("side"),
          messageId: MessageId.make("user"),
          status: "shown",
          draft: { ...state.draft, runtimeMode: "approval-required" },
        },
      ],
    } as const;
    state.draft = returned;
    appAtomRegistry.set(composerDraftsAtom, { "secondary:thread": returned });
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(composer.runtimeMode).toBe("approval-required");
    composer.onUpdateInteractionMode("plan");
    expect(state.updateSettings).toHaveBeenCalledWith("secondary:thread", {
      interactionMode: "default",
    });
  });

  it("consumes an approval reply without queueing a parent message", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    const requests = useSelectedThreadRequests();
    const approval = { ...state.pendingRequests.approvals[0]!, supportsFeedback: true };
    const messageId = await composer.onSendMessage(undefined, async (text) =>
      (await sendApprovalFeedback(approval, text, requests.onRespondToApproval))
        ? "responded"
        : false,
    );
    expect(messageId).toBeNull();
    expect(state.approve).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: {
        threadId: "thread",
        requestId: "approval",
        decision: "decline",
        feedback: "Keep my draft",
      },
    });
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).toHaveBeenCalledOnce();
  });

  it("keeps a connected read-only task's draft instead of queueing it with another environment's grant", async () => {
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(await composer.onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
    composer.onChangeDraftMessage("Edited locally");
    composer.onUpdateInteractionMode("plan");
    expect(state.draft.text).toBe("Edited locally");
    expect(state.updateSettings).toHaveBeenCalledWith("secondary:thread", {
      interactionMode: "plan",
    });
  });

  it("compacts a stale thread before sending unless kept or a fresh session is armed", async () => {
    state.grantedEnvironments.add("secondary");
    state.projection = {
      thread: {
        ...state.thread,
        activeProviderThreadId: null,
        lineage: { rootThreadId: "thread", parentThreadId: null, relationshipToParent: null },
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [],
      updatedAt: DateTime.makeUnsafe(0),
    } as unknown as OrchestrationV2ThreadProjection;
    state.compactModel = "gpt-5.4";
    // The notice's minute clock (the epoch here) trails a deadline the send's exact time has passed.
    state.compactDueAt = "2026-01-01T00:00:00.000Z";
    const unannounced = useThreadComposerState(NO_SIDE_CHATS);
    expect(unannounced.compactBeforeSend).toBeNull();
    await unannounced.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
    );
    state.compactDueAt = "";
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(composer.compactBeforeSend?.tokens).toBe(248_000);
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ compactBeforeSend: true }),
    );
    // A model picked after the last render still decides the send.
    state.draft = {
      ...state.draft,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    };
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
    );
    state.draft = { ...state.draft, modelSelection: undefined };
    composer.compactBeforeSend?.toggleKeepFullHistory();
    const kept = useThreadComposerState(NO_SIDE_CHATS);
    expect(kept.compactBeforeSend?.keepFullHistory).toBe(true);
    kept.compactBeforeSend?.toggleKeepFullHistory();
    const compactAgain = useThreadComposerState(NO_SIDE_CHATS);
    expect(compactAgain.compactBeforeSend?.keepFullHistory).toBe(false);
    await compactAgain.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ compactBeforeSend: true }),
    );
    compactAgain.compactBeforeSend?.toggleKeepFullHistory();
    await useThreadComposerState(NO_SIDE_CHATS).onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
    );
    // Keeping covers one send, as on web.
    expect(useThreadComposerState(NO_SIDE_CHATS).compactBeforeSend?.keepFullHistory).toBe(false);
    state.freshPending = true;
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
    );
    expect(state.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ freshContext: true }));
  });

  it("starts a side chat for /side instead of sending to the thread", async () => {
    state.grantedEnvironments.add("secondary");
    state.serverConfig = {
      ...state.serverConfig,
      environment: { capabilities: { sideChats: true } },
    } as ServerConfig;
    // The thread gets the composer's mode and model only on its next send.
    const selection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    };
    state.draft = {
      ...state.draft,
      text: "/side why does this fail?",
      modelSelection: selection,
      runtimeMode: "approval-required",
      interactionMode: "default",
    };
    state.thread.interactionMode = "plan";
    const startSideChat = rs.fn(async () => true);
    const composer = useThreadComposerState({ startSideChat });
    expect(composer.sideChatUnavailableReason).toBeNull();
    expect(await composer.onSendMessage()).toBeNull();
    expect(startSideChat).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "secondary", threadId: "thread" },
      { text: "why does this fail?", attachments: [], titleSeed: "why does this fail?" },
      { runtimeMode: "approval-required", interactionMode: "default", modelSelection: selection },
      expect.objectContaining({ sentBefore: false }),
    );
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).toHaveBeenCalled();

    // Attachments and context go to the side chat, bound to their uploaded ids.
    rs.clearAllMocks();
    state.thread.interactionMode = "default";
    const imageRecord = {
      version: 1,
      kind: "image",
      contextId: "image-shot",
      label: "shot.png",
      attachmentId: "shot",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1,
    } as OrchestrationMessageContext["records"][number];
    state.draft = {
      ...state.draft,
      text: "/side what is this?",
      interactionMode: "plan",
      attachments: [
        { id: "shot", type: "image", name: "shot.png" } as DraftComposerImageAttachment,
      ],
      context: { version: 1, records: [imageRecord] },
    };
    expect(await useThreadComposerState({ startSideChat }).onSendMessage()).toBeNull();
    expect(startSideChat).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "secondary", threadId: "thread" },
      expect.objectContaining({
        text: "what is this?",
        attachments: [expect.objectContaining({ id: "uploaded-shot" })],
        context: { version: 1, records: [{ ...imageRecord, attachmentId: "uploaded-shot" }] },
      }),
      expect.objectContaining({ interactionMode: "plan" }),
      expect.anything(),
    );
    expect(state.clearDraft).toHaveBeenCalled();
    state.draft = { ...state.draft, context: undefined };

    // The local file stays on disk until a failed send has restored the draft.
    rs.clearAllMocks();
    let heldDuringStart: string[] = [];
    startSideChat.mockImplementationOnce(async () => {
      heldDuringStart = [...state.fileHolds];
      return false;
    });
    const shot = { id: "shot", fileUri: "file:///shot.png" } as DraftComposerImageAttachment;
    const sent = { ...state.draft, attachments: [shot] };
    state.draft = sent;
    const restoring = useThreadComposerState({ startSideChat });
    expect(await restoring.onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(heldDuringStart).toEqual(["file:///shot.png"]);
    expect(state.fileHolds).toEqual([]);
    // A model the send would refuse does not start a side chat either.
    rs.clearAllMocks();
    state.serverConfig = {
      ...state.serverConfig,
      providers: [{ instanceId: "codex", driver: "codex", enabled: false, models: [] }],
    } as unknown as ServerConfig;
    state.draft = { ...state.draft, attachments: [] };
    expect(await useThreadComposerState({ startSideChat }).onSendMessage()).toBeNull();
    expect(startSideChat).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledOnce();
  });

  it("rechecks a retained send callback before clearing or queueing the draft", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    state.grantedEnvironments.delete("secondary");
    expect(await composer.onSendMessage()).toBeNull();
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.enqueue).not.toHaveBeenCalled();
    state.grantedEnvironments.add("secondary");
    expect(await composer.onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: "secondary",
        threadId: "thread",
        text: "Keep my draft",
      }),
    );
  });

  // `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
  it("sends an empty thread's first message to an installed agent when its stored one is missing", async () => {
    state.grantedEnvironments.add("secondary");
    const claude = ProviderInstanceId.make("claudeAgent");
    state.serverConfig = {
      ...state.serverConfig,
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: false,
          status: "error",
          auth: { status: "unknown" },
          models: [],
          slashCommands: [],
        },
        {
          instanceId: claude,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          models: [{ slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false }],
          slashCommands: [],
        },
      ],
    } as unknown as ServerConfig;
    expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSelection: expect.objectContaining({ instanceId: claude }),
      }),
    );
  });

  it("queues a goal command with the thread's settings and leaves the draft alone", async () => {
    state.grantedEnvironments.add("secondary");
    state.draft.modelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5-5",
    };
    Object.assign(state.draft, { runtimeMode: "approval-required" });
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(await composer.onSendCommand("/goal clear")).toBe("message");
    expect(state.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId: "secondary",
        threadId: "thread",
        text: "/goal clear",
        restoreToDraft: false,
        attachments: [],
        modelSelection: state.thread.modelSelection,
        runtimeMode: state.thread.runtimeMode,
      }),
    );
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.draft.text).toBe("Keep my draft");
  });

  it("rechecks the operate grant before queueing a command", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    state.grantedEnvironments.delete("secondary");
    expect(await composer.onSendCommand("/goal clear")).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it("rechecks the target environment before an approval response", async () => {
    state.grantedEnvironments.add("secondary");
    const requests = useSelectedThreadRequests();
    state.grantedEnvironments.delete("secondary");
    await requests.onRespondToApproval(RuntimeRequestId.make("approval"), "accept");
    expect(state.approve).not.toHaveBeenCalled();
    state.grantedEnvironments.add("secondary");
    await requests.onRespondToApproval(RuntimeRequestId.make("approval"), "accept");
    expect(state.approve).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: { threadId: "thread", requestId: "approval", decision: "accept" },
    });
  });

  it.each([
    ["a typed", "Maybe this shade"],
    ["an image-only", ""],
  ])(
    "moves %s answer's image to the thread draft when an option replaces it, and sends the option alone",
    async (_kind, typed) => {
      state.grantedEnvironments.add("secondary");
      const requestId = RuntimeRequestId.make("input");
      state.pendingRequests = {
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-09-05T00:00:00.000Z",
            responseCapability: "live",
            dismissible: false,
            questions: [state.question],
          },
        ],
      };
      const key = questionAttachmentDraftKey(
        EnvironmentId.make("secondary"),
        ThreadId.make("thread"),
        requestId,
        state.question.id,
      );
      const image: DraftComposerImageAttachment = {
        type: "image",
        id: "shade",
        name: "shade.png",
        mimeType: "image/png",
        sizeBytes: 5,
        previewUri: "file:///shade.png",
        fileUri: "file:///shade.png",
        uploadedAttachmentId: "uploaded-shade",
        uploadEnvironmentId: EnvironmentId.make("secondary"),
      };
      appAtomRegistry.set(composerDraftsAtom, { [key]: { text: "", attachments: [image] } });
      state.appendAttachments.mockReturnValueOnce(0);
      state.clearDraft.mockImplementationOnce((draftKey: string) => {
        const { [draftKey]: _cleared, ...drafts } = appAtomRegistry.get(composerDraftsAtom);
        appAtomRegistry.set(composerDraftsAtom, drafts);
      });
      // The mocked draft store serves one draft for every key.
      state.draft.attachments = [image];
      if (typed) {
        useSelectedThreadRequests().onChangeUserInputCustomAnswer(
          requestId,
          state.question.id,
          typed,
        );
      }

      useSelectedThreadRequests().onSelectUserInputOption(requestId, state.question, "TypeScript");

      expect(state.appendAttachments).toHaveBeenCalledWith(
        "secondary:thread",
        [image],
        expect.anything(),
      );
      await useSelectedThreadRequests().onSubmitUserInput();
      expect(state.answer).toHaveBeenCalledWith({
        environmentId: "secondary",
        input: { threadId: "thread", requestId: "input", answers: { language: "TypeScript" } },
      });
    },
  );

  it.each([
    ["the thread draft has no room for it", "Too many attachments", 0],
    ["a two-image batch is still being prepared", "Attachments are not ready", 1],
  ])(
    "does not take an option over an image-only answer while %s",
    async (_reason, alert, preparing) => {
      state.grantedEnvironments.add("secondary");
      const requestId = RuntimeRequestId.make(`refused-${preparing}`);
      state.pendingRequests = {
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-09-05T00:00:00.000Z",
            responseCapability: "live",
            dismissible: false,
            questions: [state.question],
          },
        ],
      };
      const key = questionAttachmentDraftKey(
        EnvironmentId.make("secondary"),
        ThreadId.make("thread"),
        requestId,
        state.question.id,
      );
      const image: DraftComposerImageAttachment = {
        type: "image",
        id: "shade",
        name: "shade.png",
        mimeType: "image/png",
        sizeBytes: 5,
        previewUri: "file:///shade.png",
        fileUri: "file:///shade.png",
        uploadedAttachmentId: "uploaded-shade",
        uploadEnvironmentId: EnvironmentId.make("secondary"),
      };
      const draft = { text: "", attachments: [image] };
      appAtomRegistry.set(composerDraftsAtom, { [key]: draft });
      state.questionDrafts = { [key]: draft };
      state.draft.attachments = [image];
      state.appendAttachments.mockReturnValueOnce(1);
      // One paste or picker batch is one preparation, however many images it holds.
      appAtomRegistry.set(questionAttachmentPreparationAtom, preparing ? { [key]: preparing } : {});

      useSelectedThreadRequests().onSelectUserInputOption(requestId, state.question, "TypeScript");

      expect(Alert.alert).toHaveBeenCalledWith(alert);
      expect(state.clearDraft).not.toHaveBeenCalled();
      if (preparing) expect(state.appendAttachments).not.toHaveBeenCalled();
      // The image is still the question's answer, with no option beside it.
      const answer = useSelectedThreadRequests().activePendingUserInputDrafts[state.question.id];
      expect(answer).toMatchObject({ attachmentCount: 1 });
      expect(answer).not.toHaveProperty("selectedOptionValues");
    },
  );

  it.each([
    { closed: "cancelled", status: "cancelled" },
    { closed: "expired", status: "expired" },
    { closed: "dismissed", status: "resolved" },
  ] as const)(
    "returns a typed custom answer to the thread draft when its question is $closed",
    async ({ closed, status }) => {
      const requestId = RuntimeRequestId.make(`unsent-${closed}`);
      const environmentId = EnvironmentId.make("secondary");
      const threadId = ThreadId.make("thread");
      state.draft.text = "";
      state.pendingRequests = {
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-09-05T00:00:00.000Z",
            responseCapability: "live",
            dismissible: false,
            questions: [state.question],
          },
        ],
      };
      const typed = "A long answer I typed but did not send";
      useSelectedThreadRequests().onChangeUserInputCustomAnswer(
        requestId,
        state.question.id,
        typed,
      );

      if (closed === "dismissed") {
        state.grantedEnvironments.add(environmentId);
        await useSelectedThreadRequests().onDismissUserInput();
        expect(state.dismiss).toHaveBeenCalledOnce();
      }
      const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
      announce([{ id: requestId, status: "pending" }]);
      announce([{ id: requestId, status }]);

      const threadDraftWrites = [
        state.draft.text,
        ...rs.mocked(appendComposerDraftText).mock.calls,
        ...state.mergeDraft.mock.calls,
      ].filter((write) => JSON.stringify(write).includes(typed));
      expect(threadDraftWrites).not.toEqual([]);
    },
  );

  it("keeps answer drafts editable after revocation while blocking their submission", async () => {
    state.pendingRequests = {
      approvals: [],
      userInputs: [
        {
          requestId: RuntimeRequestId.make("input"),
          createdAt: "2026-09-05T00:00:00.000Z",
          responseCapability: "live",
          dismissible: false,
          questions: [state.question],
        },
      ],
    };
    const requestId = RuntimeRequestId.make("input");
    useSelectedThreadRequests().onSelectUserInputOption(requestId, state.question, "TypeScript");
    state.grantedEnvironments.add("secondary");
    const requests = useSelectedThreadRequests();
    expect(requests.activePendingUserInputAnswers).toEqual({ language: "TypeScript" });
    state.grantedEnvironments.delete("secondary");
    await requests.onSubmitUserInput();
    expect(state.answer).not.toHaveBeenCalled();
    expect(useSelectedThreadRequests().activePendingUserInputAnswers).toEqual({
      language: "TypeScript",
    });
    state.grantedEnvironments.add("secondary");
    await requests.onSubmitUserInput();
    expect(state.answer).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: { threadId: "thread", requestId: "input", answers: { language: "TypeScript" } },
    });
  });
});

describe("mobile handoff preview and submission", () => {
  it("follows project enablement and provider availability for the selected destination", async () => {
    state.grantedEnvironments.add("secondary");
    const instanceId = ProviderInstanceId.make("antigravity");
    const projectId = ProjectId.make(state.thread.projectId);
    const selection = { instanceId, model: "gemini" };
    const provider = {
      instanceId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: false,
      installed: true,
      auth: { status: "authenticated" as const },
      availability: "available" as "available" | "unavailable",
      models: [{ slug: selection.model }],
      slashCommands: [],
    };
    const projectOverride = { enabled: false };
    state.serverConfig = {
      ...state.serverConfig,
      providers: [provider],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: { [instanceId]: { driver: provider.driver, enabled: false } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: projectOverride } },
        },
      },
    } as unknown as ServerConfig;
    state.draft.modelSelection = selection;
    appAtomRegistry.set(composerDraftsAtom, { "secondary:thread": state.draft });
    const source = v2Projection.thread.modelSelection;
    state.projection = {
      ...v2Projection,
      runs: [
        {
          id: RunId.make("source-run"),
          threadId: v2Projection.thread.id,
          ordinal: 1,
          providerInstanceId: source.instanceId,
          modelSelection: source,
          providerThreadId: null,
          userMessageId: MessageId.make("source-message"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: v2Now,
          startedAt: v2Now,
          completedAt: v2Now,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: v2Projection.thread.id,
          sourceItemId: TurnItemId.make("reply"),
          item: {
            id: TurnItemId.make("reply"),
            threadId: v2Projection.thread.id,
            runId: RunId.make("source-run"),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "assistant_message",
            messageId: MessageId.make("reply"),
            status: "completed",
            title: null,
            text: "Task started",
            streaming: false,
            startedAt: v2Now,
            completedAt: v2Now,
            updatedAt: v2Now,
          },
        },
      ],
    };

    const disabled = useThreadComposerState(NO_SIDE_CHATS);
    expect(disabled.pendingHandoff).toBeNull();
    expect(await disabled.onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();

    projectOverride.enabled = true;
    expect(useThreadComposerState(NO_SIDE_CHATS).pendingHandoff).toEqual({
      from: [source],
      to: selection,
    });

    provider.availability = "unavailable";
    const unavailable = useThreadComposerState(NO_SIDE_CHATS);
    expect(unavailable.pendingHandoff).toBeNull();
    expect(await unavailable.onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();

    provider.availability = "available";
    const available = useThreadComposerState(NO_SIDE_CHATS);
    expect(available.pendingHandoff).toEqual({ from: [source], to: selection });
    expect(await available.onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        modelSelection: selection,
        text: "Keep my draft",
      }),
    );
    expect(state.clearDraft).toHaveBeenCalledTimes(1);
  });
});
