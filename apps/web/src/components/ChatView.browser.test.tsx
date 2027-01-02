import { asLocator, pressKeys, typeKeys } from "../../test/browserActions";
import { createMemoryHistory } from "@tanstack/react-router";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { DESKTOP_RELAUNCH_EVENT } from "@t3tools/contracts/desktopBootstrap";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DesktopSnapShot,
  DesktopSnapShotEvent,
  DesktopSnapShotId,
} from "@t3tools/contracts/ipc";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  pendingWorktreeSetupStage,
  WORKTREE_SETUP_STAGE_ORDER,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts/worktreeSetup";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionTransientError,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { makeUnconfirmedSideChatForks } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import {
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { expect, it, rs } from "@rstest/core";
import { commands, page } from "@rstest/browser";

// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { deriveTimelineWorking } from "~/components/ChatView.logic";
import { environmentCatalog } from "~/connection/catalog";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  updateClientSettings,
} from "~/hooks/useSettings";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import {
  clearComposerDraftsEnvironment,
  COMPOSER_DRAFT_STORAGE_KEY,
  composerFileNeedsReattach,
  DraftId,
  readComposerDraftPrompt,
  type SavedSend,
  savedSendId,
  selectSavedSends,
  shownSendSettings,
  subscribeComposerDraftModelReconciliation,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { draftSendState } from "~/components/chat/chatViewSend";
import { askAboutDelivery } from "~/components/chat/savedSends";
import { draftHistory } from "~/composerDraftHistory";
import { isSentMessage } from "~/composerDraftVersions";
import { buildMessageContext } from "~/lib/composerContextRecords";
import {
  forgetVoiceRecording,
  readVoiceRecording,
  saveVoiceRecording,
} from "~/lib/voiceRecordingStore";
import { useOperatorPresenceSnapshot } from "~/components/plugins/useOperatorPresence";
import { useRightPanelStore } from "~/rightPanelStore";
import { toastManager } from "~/components/ui/toast";
import { releaseAttachmentUpload, useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { AppRoot } from "~/AppRoot";
import { getRouter } from "~/router";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { environmentShell } from "~/state/shell";
import {
  environmentThreadShells,
  threadEnvironment,
  environmentThreadDetails,
} from "~/state/threads";
import { restoreRelaunchState, saveStateOnRelaunch } from "~/relaunchState";
import { openThreadPopout, threadPopoutWindow, useThreadPopoutStore } from "~/threadPopoutStore";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  abandonPendingCommand,
  publishServerConfig,
  makeServerConfig,
  answerRpc,
  dispatchedCommands,
  dropConnection,
  installFakeEnvironment as installSharedFakeEnvironment,
  publishFakeThread,
  publishFakeThreads,
  pushThreadEvent,
  rejectPendingCommand,
  threadWithHistory,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { closeDraftTabs, openDraftTab } from "../../test/draftTab";
import { openApp } from "../../test/openApp";
import { trackPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { act, fakeTimers, render, stubGlobal } from "../../test/render";

import { within } from "@testing-library/dom";

/**
 * The fake environment, which takes what a test leaves behind along: an upload that never ends keeps
 * one of the three slots there are, a notice without a time limit covers the next test's page, and a
 * message that waits asks its server.
 */
function installFakeEnvironment(...args: Parameters<typeof installSharedFakeEnvironment>) {
  const environment = installSharedFakeEnvironment(...args);
  return {
    [Symbol.dispose]: () => {
      environment[Symbol.dispose]();
      for (const imageId of Object.keys(useAttachmentUploadStore.getState().uploadsByImageId)) {
        releaseAttachmentUpload(imageId);
      }
      toastManager.close();
      const { draftsByThreadKey, draftThreadsByThreadKey, savedSendsByThreadKey } =
        useComposerDraftStore.getInitialState();
      useComposerDraftStore.setState({
        draftsByThreadKey,
        draftThreadsByThreadKey,
        savedSendsByThreadKey,
      });
      window.dispatchEvent(new Event("beforeunload"));
      for (const storage of [localStorage, sessionStorage])
        for (const key of Object.keys(storage))
          if (key.startsWith("t3code:composer-draft")) storage.removeItem(key);
      void useComposerDraftStore.persist.rehydrate();
    },
  };
}

/** Sizes the window for one test. What a test leaves behind moves the next one's layout. */
async function resizeWindow(width: number, height: number): Promise<AsyncDisposable> {
  const { innerWidth, innerHeight } = window;
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
}

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/**
 * Accepts every attachment upload without sending its bytes, once `until` settles, until disposed.
 * Uploads fail if it rejects.
 */
function acceptAttachmentUploads(until?: Promise<void>): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = rs.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = rs.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    void Promise.resolve(until).then(
      () => this.dispatchEvent(new ProgressEvent("load")),
      () => this.dispatchEvent(new ProgressEvent("error")),
    );
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => commands.sendCdp("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
rs.mock("../../../../packages/client-runtime/src/connection/driver.ts", () => {
  const [actual, { fakeDriver }, Layer] = [
    rs.requireActual<typeof import("../../../../packages/client-runtime/src/connection/driver.ts")>(
      "../../../../packages/client-runtime/src/connection/driver.ts",
    ),
    rs.requireActual<typeof import("../../test/fakeEnvironment")>("../../test/fakeEnvironment"),
    rs.requireActual<typeof import("effect/Layer")>("effect/Layer"),
  ];
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = rs.hoisted(() => ({ gate: null as Promise<void> | null }));
rs.mock(import("~/lib/imageCompression"), () => {
  const actual =
    rs.requireActual<typeof import("~/lib/imageCompression")>("~/lib/imageCompression");
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = rs.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

function hostClockAhead(aheadMs: number): Disposable {
  recordServerClock(ENVIRONMENT_ID, {
    serverTimeMs: aheadMs,
    requestedAtMs: 0,
    receivedAtMs: 0,
  });
  return {
    [Symbol.dispose]: () =>
      recordServerClock(ENVIRONMENT_ID, {
        serverTimeMs: undefined,
        requestedAtMs: 0,
        receivedAtMs: 0,
      }),
  };
}

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  await using _app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  using _hostClock = hostClockAhead(120_000);
  await asLocator(editor).click();
  await insertText("Start without waiting for status");
  await pressKeys("{Enter}");
  await rs.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await expect.element(setup.getByText(/^\d\.\ds$/).first()).toBeVisible();
  await setup.getByRole("button", { name: "Details" }).click();
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeAttached();
  await expect.element(editor).toHaveText("Start without waiting for status");
});

/** A New worktree thread the server accepted and listed, whose setup still runs. */
async function renderAcceptedWorktreeThread(
  name: string,
  message: Partial<OrchestrationV2ConversationMessage> = {},
) {
  await using stack = new AsyncDisposableStack();
  stack.use(await resizeWindow(1400, 900));
  const threadId = ThreadId.make(`thread-${name}`);
  const history = threadWithHistory(threadId, 1);
  const run = {
    ...history.runs[0]!,
    status: "preparing" as const,
    startedAt: null,
    completedAt: null,
  };
  const at = run.requestedAt;
  const thread: FakeThread = {
    ...history,
    runs: [run],
    items: history.items.slice(0, 1),
    messages: [
      {
        id: run.userMessageId,
        threadId,
        runId: run.id,
        nodeId: null,
        role: "user",
        text: "Original prompt",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at,
        updatedAt: at,
        ...message,
      },
    ],
  };
  stack.use(installFakeEnvironment([thread]));
  const startedAt = DateTime.formatIso(at);
  const setup: WorktreeSetupSnapshot = {
    threadId,
    phase: "running",
    startedAt,
    endedAt: null,
    branch: null,
    baseRef: "main",
    worktreePath: null,
    setupScript: null,
    stages: WORKTREE_SETUP_STAGE_ORDER.map(pendingWorktreeSetupStage),
    error: null,
    sequence: 1,
    attemptId: "attempt-1",
  };
  stack.use(
    answerRpc(WS_METHODS.subscribeWorktreeSetup, () =>
      Stream.make(setup).pipe(Stream.concat(Stream.never)),
    ),
  );
  const cancels: unknown[] = [];
  const cancelAnswer = Promise.withResolvers<{ readonly cancelled: boolean }>();
  stack.use(
    answerRpc(WS_METHODS.worktreeSetupCancel, (input) => {
      cancels.push(input);
      return Effect.promise(() => cancelAnswer.promise);
    }),
  );
  const app = stack.use(await openApp(`/${ENVIRONMENT_ID}/${threadId}`));
  const workLocally = page.getByRole("button", { name: "Work locally", exact: true });
  await expect.element(workLocally).toBeVisible();
  const owned = stack.move();
  return {
    app,
    cancels,
    cancelAnswer,
    thread,
    workLocally,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

it("Work locally sends an accepted thread's first message again once, in the project checkout", async () => {
  await using setup = await renderAcceptedWorktreeThread("work-locally");
  const launches: OrchestrationV2ThreadLaunchInput[] = [];
  using _launch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    (input: OrchestrationV2ThreadLaunchInput) => {
      launches.push(input);
      publishFakeThreads([setup.thread, threadWithHistory(input.threadId!, 1)]);
      return Effect.succeed({ threadId: input.threadId });
    },
  );
  await setup.workLocally.dblclick();
  await rs.waitFor(() => expect(setup.cancels).toHaveLength(1));
  expect(launches).toEqual([]);
  setup.cancelAnswer.resolve({ cancelled: true });
  await rs.waitFor(() =>
    expect(setup.app.router.state.location.pathname).toBe(
      `/${ENVIRONMENT_ID}/${launches[0]?.threadId}`,
    ),
  );
  expect(setup.cancels).toHaveLength(1);
  expect(launches).toHaveLength(1);
  expect(launches[0]).toMatchObject({
    workspaceStrategy: { type: "root" },
    initialMessage: { text: "Original prompt" },
  });
  expect(launches[0]!.threadId).not.toBe(setup.thread.id);
});

it("reports a first send that stopped because the user left, and keeps the draft", async () => {
  using _environment = installFakeEnvironment([]);
  const workspace = Promise.withResolvers<{
    envMode: "local" | "worktree";
    startFromOrigin: boolean;
  }>();
  // A worktree launch waits for the project's layout commands.
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  const draftId = DraftId.make("draft-leave-after-send");
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const other = threadWithHistory("leave-after-send-other", 1);
  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId: ThreadId.make("thread-leave-after-send"),
    envMode: "local",
  });
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  const launch = rs.fn(() => Effect.never);
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
  await using app = await openApp(`/draft/${draftId}`);
  trackPendingWorkspaceDefault(
    draftId,
    projectRef,
    { envMode: "local", startFromOrigin: false },
    workspace.promise,
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await asLocator(editor).click();
  await insertText("send after leaving");
  await pressKeys("{Enter}");
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await rs.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`),
  );
  workspace.resolve({ envMode: "worktree", startFromOrigin: false });
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await asLocator(page.getByRole("button", { name: "Open draft", exact: true })).click();
  await expect.element(editor).toHaveText("send after leaving");
  expect(launch).not.toHaveBeenCalled();

  await asLocator(editor).click();
  await pressKeys("{Enter}");
  await rs.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  await expect.element(page.getByText("Message not sent")).not.toBeAttached();
});

it("a waiting send follows Auto balance to another machine, but not a project switch", async () => {
  const other = EnvironmentId.make("environment-render-other");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: ProjectId.make("project-docs"), title: "docs" }],
    repositoryIdentity: {
      canonicalKey: "github.com/render/render",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/render/render",
      },
    },
  });
  let busy = other;
  let reading: Promise<unknown> = Promise.resolve();
  using _resources = answerRpc(WS_METHODS.serverGetHostResources, (_input, environmentId) =>
    Effect.promise(() => reading).pipe(
      Effect.as({
        sampledAt: 0,
        cpuUtilization: environmentId === busy ? 0.9 : 0.1,
        cpuCount: 8,
        availableMemoryBytes: 8_000,
        totalMemoryBytes: 16_000,
      }),
    ),
  );
  const launchedOn: EnvironmentId[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (_input, environmentId) => {
    launchedOn.push(environmentId);
    return Effect.never;
  });
  const draftId = DraftId.make("draft-auto-moves");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-auto-moves"),
      envMode: "local",
      workspaceExplicit: true,
    });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, other);
  });
  await using app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  // The first machine must be up, or the balancer's wait below also covers the app's first load.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    loadBalancingEnabled: true,
  });
  const connectionId = "bearer:other";
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ environmentId: other, label: "Other", connectionId }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: other,
        label: "Other",
        httpBaseUrl: "http://other.test",
        wsBaseUrl: "ws://other.test",
      }),
      credential: new BearerConnectionCredential({ token: "token" }),
    }),
  );
  const draft = () => useComposerDraftStore.getState().getDraftSession(draftId);
  // Registration returns before the second connection and its resource sample are ready.
  await rs.waitFor(() => expect(draft()?.loadBalancedEnvironmentId).toBe(ENVIRONMENT_ID), LATE);
  await asLocator(editor).click();
  await insertText("run where there is room");
  busy = ENVIRONMENT_ID;
  await pressKeys("{Enter}");
  await rs.waitFor(() => expect(launchedOn).toEqual([other]));
  expect(within(document.body).queryByText("Message not sent")).toBeNull();

  using _files = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "t3.json",
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    }),
  );
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const store = useComposerDraftStore.getState();
  const changedNotice = page.getByText(/^Draft changed while preparing this message/);
  for (const wait of ["pick", "base"] as const) {
    const switched = DraftId.make(`draft-project-switch-${wait}`);
    const loaded = Promise.withResolvers<void>();
    store.setProjectDraftThreadId(projectRef, switched, {
      threadId: ThreadId.make(`thread-project-switch-${wait}`),
      envMode: "worktree",
      workspaceExplicit: true,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: ENVIRONMENT_ID,
    });
    // A model picked by hand moves along, so the switch itself is no edit.
    store.setModelSelection(
      switched,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      { explicit: true },
    );
    const listRefs = rs.fn((_input: never, _environmentId: EnvironmentId) =>
      Effect.promise(() => loaded.promise).pipe(Effect.as({ refs: [] })),
    );
    using _refs = answerRpc(WS_METHODS.vcsListRefs, listRefs);
    if (wait === "pick") reading = loaded.promise;
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId: switched } });
    await expect.element(editor).toHaveText("");
    await asLocator(editor).click();
    await insertText("start in the right place");
    await pressKeys("{Enter}");
    if (wait === "base")
      await rs.waitFor(() => expect(listRefs).toHaveBeenCalledWith(expect.anything(), other));
    await asLocator(page.getByRole("combobox", { name: "render" })).click();
    await asLocator(page.getByRole("option", { name: /docs\s*On / })).click();
    await rs.waitFor(() => expect(store.getDraftSession(switched)?.environmentId).toBe(other));
    loaded.resolve();
    // The message was meant for the first project, so nothing may start in the picked one.
    await expect.element(changedNotice).toBeVisible();
    expect(launchedOn).toEqual([other]);
  }
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    await using _app = await openApp(`/draft/${draftId}`);
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(within(document.body).getByTestId("composer-editor").textContent).toBe("");
    await asLocator(editor).click();
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    within(document.body)
      .getByTestId("composer-editor")
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Preview shot.png" })).toBeEnabled();
    if (kind === "text with an image") await insertText("Describe this");
    await pressKeys("{Enter}");
    await rs.waitFor(() => expect(launch.calls).toHaveLength(1));
    await pressKeys("next draft");
    await expect.element(editor).toHaveText("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveText("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(within(document.body).queryByText("Copy message")).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = rs
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = rs.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await rs.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      within(document.body)
        .getByTestId("composer-editor")
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(within(document.body).getByTestId("composer-editor").textContent).toContain(
      "Describe this",
    );
    await rs.waitFor(() =>
      expect(within(document.body).queryAllByRole("img", { name: "shot.png" })).toHaveLength(1),
    );
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    await using app = await openApp(
      kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`,
    );
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await asLocator(editor).click();
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    within(document.body)
      .getByTestId("composer-editor")
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await pressKeys("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await pressKeys(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeAttached();
    await expect.element(editor).toHaveText("check image now");

    // Enter arms again; Esc cancels cleanly.
    await pressKeys("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await pressKeys("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeAttached();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await pressKeys("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await rs.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await using _window = await resizeWindow(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await asLocator(editor).click();
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (within(document.body).getByTestId("composer-editor") as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeAttached();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  await using _app = await openApp(`/draft/${draftId}`);
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await asLocator(editor).click();
  await pressKeys("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeAttached();
  await pressKeys("{ControlOrMeta>}s{/ControlOrMeta}");

  await rs.waitFor(() =>
    expect(within(document.body).getByTestId("composer-editor").textContent).toContain("Check"),
  );
  expect(within(document.body).getByTestId("composer-editor").textContent).not.toContain(
    "[package.json](package.json)",
  );
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  await using app = await openApp("/");
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toBeFocused();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await rs.waitFor(() =>
    expect(
      within(document.body).getByTestId("composer-editor").textContent?.trimEnd().endsWith("/"),
    ).toBe(true),
  );
});

it("a message sends in browsers without Promise.withResolvers, such as Safari before 17.4", async () => {
  const thread = threadWithHistory("send-old-safari", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await asLocator(editor).click();
  await insertText("Hi?");

  const withResolvers = Object.getOwnPropertyDescriptor(Promise, "withResolvers")!;
  using _oldSafari = {
    [Symbol.dispose]: () => Object.defineProperty(Promise, "withResolvers", withResolvers),
  };
  Reflect.deleteProperty(Promise, "withResolvers");
  // main.tsx loads this before the app; openApp starts at AppRoot, past it.
  rs.requireActual("~/browserPolyfills");
  await pressKeys("{Enter}");

  await rs.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(editor).not.toContainText("Hi?");
});

it("a rejected send leaves the timeline and tells panels nothing, unlike an accepted one", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  let hold = true;
  using _runs = answerRuns(() => []);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => hold && command.type === "message.dispatch",
  });
  const actions = rs.fn((event: Event) => "detail" in event && event.detail);
  document.addEventListener("t3:operator-action", actions);
  using _actions = {
    [Symbol.dispose]: () => document.removeEventListener("t3:operator-action", actions),
  };
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await asLocator(editor).click();
  await pressKeys("Failed prompt{Enter}");
  await rs.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await editor.focus();
  await insertText("Next draft");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await rs.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe("Next draft"));

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  // It is offered beside the new draft, once, and is nowhere in the timeline.
  const failed = page.getByRole("region", { name: "Another version of this draft" });
  await expect.element(failed.getByText("Failed prompt")).toBeVisible(LATE);
  await expect.poll(() => within(document.body).queryAllByText("Failed prompt")).toHaveLength(1);
  expect(within(document.body).getByTestId("composer-editor").textContent).toContain("Next draft");

  expect(actions).not.toHaveBeenCalled();
  hold = false;
  // A script pressing the button sends, and tells panels nothing.
  document
    .querySelector<HTMLButtonElement>('[data-chat-composer-form] button[type="submit"]')!
    .click();
  await expect
    .poll(() => within(document.body).getByTestId("composer-editor").textContent)
    .toBe("");
  await asLocator(editor).click();
  await pressKeys("Typed by hand{Enter}");
  await rs.waitFor(() => expect(actions).toHaveReturnedWith({ kind: "sent" }));
  expect(actions).toHaveBeenCalledOnce();
});

it("a send leaves a queued message alone that was opened for an edit before it ended", async () => {
  const history = threadWithHistory("rejected-send-edit", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await asLocator(editor).click();
  await pressKeys("Failed prompt");
  // The send waits for this image, so it clears its draft after the edit opened.
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  const draftKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  addPreparingComposerImages(draftKey, [image]);
  await pressKeys("{Enter}");
  await asLocator(page.getByLabel("Edit queued message")).click();
  // The placeholder of a queued run whose message is not loaded.
  await expect.element(editor).toHaveText("Queued message");
  removePreparingComposerImages(draftKey, new Set([image.id]));
  await rs.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );

  await rejectPendingCommand("The message was refused.");
  await expect.element(page.getByText("The message was refused.")).toBeVisible();
  await pressKeys("{Enter}");
  await rs.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", text: "Queued message" }),
    ),
  );
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await page.getByTestId("composer-editor").click();
  await pressKeys("{Enter}");

  await rs.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer dismisses usage limits before stopping the turn", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [
      {
        ...CODEX_PROVIDER,
        usageLimits: {
          checkedAt: "2026-01-01T00:00:00.000Z",
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 40 }],
        },
      },
    ],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await page.getByTestId("composer-editor").click();
  await insertText("/usage-limits");
  await pressKeys("{Enter}");
  const dismissUsage = page.getByRole("button", { name: "Dismiss usage limits" });
  await expect.element(dismissUsage).toBeVisible();
  await pressKeys("{Escape}");
  await expect.element(dismissUsage).not.toBeAttached();
  expect(
    dispatchedCommands().some(({ type }) => /^(thread\.stop|run\.interrupt)$/.test(type)),
  ).toBe(false);

  await pressKeys("{Escape}");

  await rs.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping", exact: true }))
    .toBeDisabled({ timeout: 2_000 });
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await using _window = await resizeWindow(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await asLocator(editor).click();
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    within(document.body)
      .getByRole("textbox", { name: `Message ${thread.title}` })
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await pressKeys("{Enter}");
    await expect.element(image).not.toBeAttached();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await rs.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveCount(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await asLocator(editor).click();
  await insertText("/side ");
  await pressKeys("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start offers the message beside the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await rs.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(otherVersion.getByText("/side what is this?")).toBeVisible(LATE);
  await expect.element(editor).toHaveText("next draft");
  await useOtherVersion();
  await expect.element(image).toBeVisible();
  await expect.element(editor).toContainText("/side what is this?");
  await expect.element(otherVersion.getByText("next draft")).toBeVisible();
});

/** What lets a thread go on with another provider while no session is live. */
const codexThread = ({ id, runs }: FakeThread) => ({
  id: ProviderThreadId.make(`${id}-codex`),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerSessionId: null,
  appThreadId: id,
  ownerNodeId: null,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "idle" as const,
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  createdAt: runs[0]!.requestedAt,
  updatedAt: runs[0]!.requestedAt,
});

/** A thread on gpt-5.4 in chat mode with full access, whose composer picks otherwise for `/side`. */
async function renderSideChatDraft(
  name: string,
  runtimeMode: RuntimeMode,
  options: Parameters<typeof installFakeEnvironment>[1],
  /** A side chat an earlier start made without learning that it did. */
  unconfirmed?: FakeThread,
  beforeSend?: (threadRef: ScopedThreadRef) => void,
  message: {
    readonly prompt: string;
    readonly image?: false;
    readonly plans?: FakeThread["plans"];
    /** Sent with this model instead of GPT-5.5. */
    readonly model?: ModelSelection;
  } = { prompt: "/side what is this?" },
) {
  const history = threadWithHistory(name, 1);
  const thread: FakeThread = {
    ...history,
    ...(message.plans && { plans: message.plans }),
    ...(message.model && { providerThreads: [codexThread(history)] }),
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  if (unconfirmed) {
    makeUnconfirmedSideChatForks(() => window.sessionStorage).write(threadRef, {
      targetThreadId: unconfirmed.id,
      commandId: CommandId.make(`${name}-fork`),
    });
  }
  const environment = installFakeEnvironment(
    unconfirmed ? [thread, unconfirmed] : [thread],
    options,
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    planModeEnabled: true,
  });
  const store = useComposerDraftStore.getState();
  store.setModelSelection(
    threadRef,
    message.model ?? { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    { explicit: true, replaceOptions: true },
  );
  store.setRuntimeMode(threadRef, runtimeMode);
  store.setInteractionMode(threadRef, "plan");
  store.setPrompt(threadRef, message.prompt);
  const file = new File([PNG], "shot.png", { type: "image/png" });
  const images: Parameters<typeof store.addImages>[1] = [
    {
      type: "image",
      id: `${name}-image`,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
      previewUrl: URL.createObjectURL(file),
    },
  ];
  if (message.image !== false) store.addImages(threadRef, images);
  beforeSend?.(threadRef);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  let app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  // An ordinary message shows its image in the timeline.
  if (message.prompt.startsWith("/side"))
    await expect.element(page.getByRole("img", { name: "shot.png" })).not.toBeAttached();
  return {
    thread,
    threadRef,
    store,
    /** Starts a page from what this one saved. `stop` ends its send first, as a reload does. */
    async reload(stop: () => unknown = () => rejectPendingCommand("The page is gone.")) {
      window.dispatchEvent(new Event("beforeunload"));
      const [saved] = storedSends();
      const stored = { ...localStorage };
      const { sendInFlight } = draftSendState(scopedThreadKey(threadRef));
      await stop();
      await rs.waitFor(() => expect(sendInFlight.current).toBe(false));
      await app[Symbol.asyncDispose]();
      // A page that is gone writes nothing more.
      localStorage.clear();
      for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
      await useComposerDraftStore.persist.rehydrate();
      app = await render(<AppRoot router={router} />, { router: false });
      await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
      return saved;
    },
    close: () => app[Symbol.asyncDispose](),
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

/** The card beside the composer, and the question to the server that comes before it. */
const otherVersion = page.getByRole("region", { name: "Another version of this draft" });
const useOtherVersion = () =>
  otherVersion.getByRole("button", { name: "Use this version" }).click();
const LATE = { timeout: 8_000 };
/** Tabs left open would go on answering to the next test's changes. */
const closesTabs = (): AsyncDisposable => ({ [Symbol.asyncDispose]: closeDraftTabs });

/** The deliveries of the sent messages the browser has. */
const storedSends = () =>
  draftHistory()
    .readDraftVersions(localStorage, isSentMessage)
    .flatMap(({ content }) => {
      const { sent } = content as {
        readonly sent?: Pick<SavedSend, "deliveries">;
      };
      return sent ? [sent.deliveries[0]] : [];
    });

/** The settings and messages sent to the side chat of the last fork. */
function sideChatCommands() {
  const target = dispatchedCommands().findLast((command) => command.type === "thread.fork");
  return dispatchedCommands().filter(
    (command) =>
      (command.type === "thread.runtime-mode.set" ||
        command.type === "thread.interaction-mode.set" ||
        command.type === "message.dispatch") &&
      command.threadId === target?.targetThreadId,
  );
}

it.each([
  { change: "nothing", runtimeMode: "approval-required", afterSend: () => {} },
  {
    change: "the model",
    runtimeMode: "approval-required",
    afterSend: (store, threadRef) =>
      store.setModelSelection(
        threadRef,
        { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        { explicit: true, replaceOptions: true },
      ),
  },
  {
    change: "wider permissions",
    runtimeMode: "approval-required",
    afterSend: (store, threadRef) => store.setRuntimeMode(threadRef, "full-access"),
  },
  {
    change: "narrower permissions",
    runtimeMode: "full-access",
    afterSend: (store, threadRef) => store.setRuntimeMode(threadRef, "approval-required"),
  },
  {
    change: "chat mode",
    runtimeMode: "approval-required",
    afterSend: (store, threadRef) => store.setInteractionMode(threadRef, "default"),
  },
] satisfies ReadonlyArray<{
  change: string;
  runtimeMode: RuntimeMode;
  afterSend: (
    store: ReturnType<typeof useComposerDraftStore.getState>,
    ref: ScopedThreadRef,
  ) => void;
}>)(
  "/side starts with the settings at Send when the user picks $change during its upload",
  async ({ change, runtimeMode, afterSend }) => {
    const upload = Promise.withResolvers<void>();
    using _uploads = acceptAttachmentUploads(upload.promise);
    await using draft = await renderSideChatDraft(
      `side-settings-${change.replace(" ", "-")}`,
      runtimeMode,
      {
        acceptCommands: true,
      },
    );
    afterSend(draft.store, draft.threadRef);
    const [send] = selectSavedSends(draft.threadRef)(useComposerDraftStore.getState());
    upload.resolve();

    await rs.waitFor(() =>
      expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
    );
    // Where a second window would send it too.
    expect(sideChatCommands()[0]).toMatchObject({ threadId: send!.deliveries[0].threadId });
    expect(sideChatCommands()).toEqual([
      // The side chat inherits full access from its thread.
      ...(runtimeMode === "full-access"
        ? []
        : [expect.objectContaining({ type: "thread.runtime-mode.set", runtimeMode })]),
      expect.objectContaining({ type: "thread.interaction-mode.set", interactionMode: "plan" }),
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ model: "gpt-5.5" }),
      }),
    ]);
  },
);

it.each([
  { earlier: "is still empty", started: false },
  { earlier: "turns out to have its own run", started: true },
])(
  "/side keeps the settings at Send when the side chat of an unconfirmed start $earlier",
  async ({ started }) => {
    const name = `side-unconfirmed-${started ? "started" : "empty"}`;
    const unconfirmed: FakeThread = {
      ...threadWithHistory(`${name}-earlier`, started ? 1 : 0),
      sideChatOf: ThreadId.make(name),
      // Unknown to this client until its fork is resent.
      ...(started ? { olderSettled: true as const } : {}),
    };
    const upload = Promise.withResolvers<void>();
    using _uploads = acceptAttachmentUploads(upload.promise);
    await using draft = await renderSideChatDraft(
      name,
      "approval-required",
      { acceptCommands: true },
      unconfirmed,
    );
    draft.store.setModelSelection(
      draft.threadRef,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      { explicit: true, replaceOptions: true },
    );
    draft.store.setRuntimeMode(draft.threadRef, "full-access");
    upload.resolve();

    await rs.waitFor(() =>
      expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
    );
    const forks = dispatchedCommands().filter((command) => command.type === "thread.fork");
    expect(forks).toHaveLength(started ? 2 : 1);
    expect(forks[0]?.targetThreadId).toBe(unconfirmed.id);
    // Either side chat has full access until told otherwise.
    expect(sideChatCommands()).toEqual([
      expect.objectContaining({
        type: "thread.runtime-mode.set",
        runtimeMode: "approval-required",
      }),
      expect.objectContaining({ type: "thread.interaction-mode.set", interactionMode: "plan" }),
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ model: "gpt-5.5" }),
      }),
    ]);
  },
);

it.each([
  { setting: "permissions", refused: "thread.runtime-mode.set", runtimeMode: "approval-required" },
  { setting: "plan mode", refused: "thread.interaction-mode.set", runtimeMode: "full-access" },
] as const)(
  "/side puts the message back when its side chat cannot take the $setting at Send",
  async ({ refused, runtimeMode }) => {
    using _uploads = acceptAttachmentUploads();
    await using draft = await renderSideChatDraft(refused.replaceAll(".", "-"), runtimeMode, {
      acceptCommands: true,
      holdCommand: (command) => command.type === refused,
    });
    await rs.waitFor(() =>
      expect(dispatchedCommands().map((command) => command.type)).toContain(refused),
    );
    await rejectPendingCommand("The setting is unavailable.");

    const fork = dispatchedCommands().find((command) => command.type === "thread.fork");
    await rs.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "thread.delete",
          threadId: fork?.targetThreadId,
          onlyIfUnused: true,
        }),
      ),
    );
    expect(sideChatCommands().map((command) => command.type)).toEqual([refused]);
    await expect.element(page.getByText("The setting is unavailable.")).toBeVisible();
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?");
    // The same message still, so a second window that has it too cannot run it again.
    expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toMatchObject([
      { shown: {}, draft: { prompt: "/side what is this?" } },
    ]);
  },
);

it.each([
  { refused: "thread.fork" },
  { refused: "thread.runtime-mode.set" },
  { refused: "message.dispatch" },
] as const)(
  "a /side message can still be sent as it was after a refused $refused",
  async ({ refused }) => {
    using _uploads = acceptAttachmentUploads();
    using _messages = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
      ({ threadId }: { readonly threadId: ThreadId }) =>
        Effect.fail(threadReadError(threadId, "ProjectionStoreThreadNotFoundError")),
    );
    let refusing = true;
    await using draft = await renderSideChatDraft(
      `side-refused-${refused.replaceAll(".", "-")}`,
      "approval-required",
      { acceptCommands: true, holdCommand: (command) => refusing && command.type === refused },
    );
    const commands = <T extends string>(type: T) =>
      dispatchedCommands().filter(
        (command): command is Extract<typeof command, { type: T }> => command.type === type,
      );
    await rs.waitFor(() => expect(commands(refused)).toHaveLength(1));
    const [{ deliveries }] = selectSavedSends(draft.threadRef)(
      useComposerDraftStore.getState(),
    ) as [SavedSend];
    draft.store.setRuntimeMode(draft.threadRef, "full-access");
    draft.store.setInteractionMode(draft.threadRef, "default");
    // Not proof that the server has not got it: a database error after the save reads the same.
    await rejectPendingCommand("Not now.");
    refusing = refused === "message.dispatch";
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    await page.getByRole("button", { name: "Submit message", exact: true }).click();

    const [fork, forkAgain] = await rs.waitFor(() => {
      expect(commands("thread.fork")).toHaveLength(2);
      return commands("thread.fork");
    });
    // The server repeats its refusal of an id, so a new side chat needs a new one.
    expect(forkAgain!.commandId).not.toBe(fork!.commandId);
    if (refused === "message.dispatch") {
      await rs.waitFor(() => expect(commands("message.dispatch")).toHaveLength(2));
      // This is: the receipt says so. The message goes on under its next ids by itself.
      refusing = false;
      const receipt = new Error("Command was previously rejected.");
      receipt.name = "OrchestratorCommandPreviouslyRejectedError";
      await rejectPendingCommand("Failed to dispatch orchestration V2 command", receipt);
    }
    await rs.waitFor(() =>
      expect(commands("message.dispatch").map(({ commandId }) => commandId)).toEqual(
        refused === "message.dispatch"
          ? [
              deliveries[0].commandId,
              deliveries[0].commandId,
              // Any window that hears of the refusal derives the same next id.
              `${deliveries[0].commandId}~1`,
            ]
          : [deliveries[0].commandId],
      ),
    );
    const sent = commands("message.dispatch").at(-1)!;
    expect(sent.threadId).toBe(forkAgain!.targetThreadId);
    expect(sent.messageId).toBe(deliveries[0].messageId);
    // The later chat-mode pick applies to the retry. Wider permissions do not.
    expect(sideChatCommands()).toMatchObject([
      { type: "thread.runtime-mode.set", runtimeMode: "approval-required" },
      { type: "message.dispatch", modelSelection: { model: "gpt-5.5" } },
      ...(refused === "message.dispatch" ? [{ type: "message.dispatch" }] : []),
    ]);
    // Nothing is left of the first side chat; the second has the message.
    expect(commands("thread.delete")).toMatchObject(
      refused === "thread.fork" ? [] : [{ threadId: fork!.targetThreadId, onlyIfUnused: true }],
    );
    // The thread keeps what the user picked for it.
    await rs.waitFor(() =>
      expect(draft.store.getComposerDraft(draft.threadRef)).toMatchObject({
        prompt: "",
        runtimeMode: "full-access",
        interactionMode: "default",
      }),
    );
  },
);

it.each([
  { failure: "a busy database", cause: "OrchestratorDispatchError" },
  { failure: "a server shutting down", cause: "ServerRuntimeStartupError" },
])(
  "a /side message runs once through $failure while sending and while retrying",
  async ({ failure, cause: name }) => {
    using _uploads = acceptAttachmentUploads();
    let saved = false;
    using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => {
      const message = dispatchedCommands().find((command) => command.type === "message.dispatch");
      return Effect.succeed({
        runs: saved ? [{ userMessageId: message!.messageId }] : [],
        messages: [],
        turnItems: [],
      });
    });
    await using draft = await renderSideChatDraft(
      `side-${failure.replaceAll(" ", "-")}`,
      "full-access",
      {
        acceptCommands: true,
        holdCommand: (command) => command.type === "message.dispatch",
      },
    );
    const sent = () =>
      dispatchedCommands().flatMap((command) =>
        command.type === "message.dispatch" ? [command] : [],
      );
    const fail = () => {
      const cause = new Error("Not now.");
      cause.name = name;
      return rejectPendingCommand("Failed to dispatch orchestration V2 command", cause);
    };
    const comesBack = () =>
      rs.waitFor(() =>
        expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?"),
      );
    await rs.waitFor(() => expect(sent()).toHaveLength(1));
    await fail();
    await comesBack();
    await page.getByRole("button", { name: "Submit message", exact: true }).click();
    await rs.waitFor(() => expect(sent()).toHaveLength(2));
    // This time the server had saved the message before it failed.
    saved = true;
    await fail();
    await rs.waitFor(() =>
      expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toEqual([]),
    );
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
    // The server knows it by its ids, so neither attempt can run beside the other.
    const { commandId, messageId } = sent()[0]!;
    expect(sent()).toMatchObject([
      { commandId, messageId },
      { commandId, messageId },
    ]);
  },
);

it("an ordinary message after /side keeps what the user picked for the thread", async () => {
  using _uploads = acceptAttachmentUploads();
  await using draft = await renderSideChatDraft("side-then-ordinary", "approval-required", {
    acceptCommands: true,
  });
  const sent = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch" ? [command] : [],
    );
  await rs.waitFor(() => expect(sent()).toHaveLength(1));
  await rs.waitFor(() =>
    expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toEqual([]),
  );
  // The side chat covers the narrow page's composer.
  useRightPanelStore.getState().close(draft.threadRef);
  draft.store.setPrompt(draft.threadRef, "carry on");
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sent()).toHaveLength(2));
  expect(sent()[1]).toMatchObject({
    threadId: draft.threadRef.threadId,
    modelSelection: { model: "gpt-5.5" },
  });
  expect(
    dispatchedCommands().filter(
      (command) => "threadId" in command && command.threadId === draft.threadRef.threadId,
    ),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "thread.runtime-mode.set",
        runtimeMode: "approval-required",
      }),
      expect.objectContaining({ type: "thread.interaction-mode.set", interactionMode: "plan" }),
    ]),
  );
});

it("a desktop relaunch keeps the page, its pop-outs and text typed just before it", async () => {
  const thread = threadWithHistory("relaunch-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const open = async () => {
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    return render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
  };
  const address = window.location.href;
  using _address = {
    [Symbol.dispose]: () => window.history.replaceState(null, "", address),
  };
  using _saving = {
    [Symbol.dispose]: saveStateOnRelaunch(() =>
      useThreadPopoutStore.getState().popouts.map((popout) => popout.threadRef),
    ),
  };
  const firstPopoutHidden = Promise.withResolvers<void>();
  {
    await using _app = await open();
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
    const firstPopout = threadPopoutWindow(threadRef);
    expect(firstPopout).toBeDefined();
    firstPopout!.addEventListener("pagehide", () => firstPopoutHidden.resolve(), { once: true });
    window.history.replaceState(null, "", "#/settings/plugins");
    useComposerDraftStore.getState().setPrompt(threadRef, "typed just before");
    window.dispatchEvent(new Event(DESKTOP_RELAUNCH_EVENT));
    const drafts = draftHistory().visibleDraftVersions(
      draftHistory().readDraftVersions(localStorage, isSentMessage),
      scopedThreadKey(threadRef),
    );
    expect(drafts).toMatchObject([{ content: { prompt: "typed just before" } }]);
  }
  expect(threadPopoutWindow(threadRef)).toBeUndefined();
  // The real relaunch exits the old window before reopening a pop-out for the same thread.
  await firstPopoutHidden.promise;

  window.history.replaceState(null, "", address.split("#")[0]);
  restoreRelaunchState();
  expect(window.location.hash).toBe("#/settings/plugins");
  await using _app = await open();
  await rs.waitFor(() => expect(threadPopoutWindow(threadRef)).toBeDefined());

  // A later start is not a relaunch.
  window.history.replaceState(null, "", address.split("#")[0]);
  restoreRelaunchState();
  expect(window.location.hash).toBe("");
});

it("losing the environment during a /side send brings the message back", async () => {
  using _uploads = acceptAttachmentUploads();
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => Effect.never);
  let gone = false;
  await using draft = await renderSideChatDraft("side-environment-lost", "full-access", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.fork",
    openSession: (session) => (gone ? Effect.never : Effect.succeed(session)),
  });
  await rs.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.fork"),
  );
  gone = true;
  dropConnection(new ConnectionTransientError({ reason: "transport", detail: "Gone" }));
  // The socket takes the request with it.
  await abandonPendingCommand();
  await rs.waitFor(() =>
    expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toMatchObject([
      { status: "returned", shown: {}, draft: { prompt: "/side what is this?" } },
    ]),
  );
  await expect.element(page.getByText("/side what is this?")).toBeVisible();
});

it.each([
  { step: "its upload", held: null },
  { step: "its fork", held: "thread.fork" },
  { step: "its permissions", held: "thread.runtime-mode.set" },
  { step: "its message", held: "message.dispatch" },
] as const)("a reload during $step brings a /side message back to send once", async ({ held }) => {
  const upload = Promise.withResolvers<void>();
  if (held !== null) upload.resolve();
  using _uploads = acceptAttachmentUploads(upload.promise);
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  let holding = true;
  await using draft = await renderSideChatDraft(
    `side-reload-${held?.replaceAll(".", "-") ?? "upload"}`,
    "approval-required",
    { acceptCommands: true, holdCommand: (command) => holding && command.type === held },
  );
  if (held !== null) {
    await rs.waitFor(() =>
      expect(dispatchedCommands().map((command) => command.type)).toContain(held),
    );
  }
  draft.store.setRuntimeMode(draft.threadRef, "full-access");
  const saved = await draft.reload(
    held === null ? () => upload.reject(new Error("The page is gone.")) : undefined,
  );
  holding = false;

  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(draft.threadRef)).toMatchObject({
    prompt: "/side what is this?",
    runtimeMode: "full-access",
  });
  expect(shownSendSettings(useComposerDraftStore.getState(), draft.threadRef)).toMatchObject({
    runtimeMode: "approval-required",
    interactionMode: "plan",
    activeProvider: "codex",
  });
  if (held === null) return;
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  const sent = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch" ? [command] : [],
    );
  await rs.waitFor(() => expect(sent()).toHaveLength(held === "message.dispatch" ? 2 : 1));
  const { commandId, messageId } = saved!;
  // The server answers a repeated command from its receipt, so these ids keep it to one run.
  for (const message of sent()) expect(message).toMatchObject({ commandId, messageId });
  if (held === "message.dispatch") expect(sent()[1]!.threadId).toBe(sent()[0]!.threadId);
  expect(sideChatCommands()).toContainEqual(
    expect.objectContaining({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" }),
  );
});

it("a /side message that got no answer goes out again as the same message", async () => {
  using _uploads = acceptAttachmentUploads();
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  await using draft = await renderSideChatDraft("side-unanswered", "full-access", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  const sent = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch" ? [command] : [],
    );
  await rs.waitFor(() => expect(sent()).toHaveLength(1));
  await abandonPendingCommand();
  await rs.waitFor(() =>
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?"),
  );
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sent()).toHaveLength(2));
  const { threadId, commandId, messageId } = sent()[0]!;
  expect(sent()[1]).toMatchObject({ threadId, commandId, messageId });

  // Edited, it is another message, and leaves no empty side chat behind.
  await abandonPendingCommand();
  await rs.waitFor(() =>
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?"),
  );
  draft.store.setPrompt(draft.threadRef, "/side what is that?");
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sent()).toHaveLength(3));
  expect(sent()[2]!.threadId).toBe(threadId);
  expect(sent()[2]!.commandId).not.toBe(commandId);
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.delete");
});

it.each([
  { where: "has", held: false },
  { where: "holds for approval", held: true },
])("a reload does not bring back a /side message its side chat $where", async ({ held }) => {
  using _uploads = acceptAttachmentUploads();
  const asked: unknown[] = [];
  using _messages = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
    (input: { readonly threadId: ThreadId }) => {
      asked.push(input.threadId);
      const message = dispatchedCommands().find((command) => command.type === "message.dispatch");
      const policyApproval = { sourceCommandId: message!.commandId };
      return Effect.succeed(
        held
          ? { runs: [], messages: [], turnItems: [{ type: "system_notice", policyApproval }] }
          : { runs: [{ userMessageId: message!.messageId }], messages: [], turnItems: [] },
      );
    },
  );
  await using draft = await renderSideChatDraft(`side-reload-arrived-${held}`, "full-access", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await rs.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await draft.reload();
  const fork = dispatchedCommands().find((command) => command.type === "thread.fork");
  await rs.waitFor(() => expect(asked).toContain(fork!.targetThreadId));
  await rs.waitFor(() =>
    expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toEqual([]),
  );
  expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
});

it("a reload keeps a /side message beside what the user typed after it, still the same message", async () => {
  using _uploads = acceptAttachmentUploads();
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  let holding = true;
  await using draft = await renderSideChatDraft(
    "side-reload-typed",
    "full-access",
    {
      acceptCommands: true,
      holdCommand: (command) => holding && command.type === "message.dispatch",
    },
    undefined,
    (threadRef) =>
      useComposerDraftStore.getState().addRestoredMessage(threadRef, {
        approvalId: "held before",
        text: "/side what is this?",
        attachmentIds: [],
      }),
  );
  const sent = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch" ? [command] : [],
    );
  await rs.waitFor(() => expect(sent()).toHaveLength(1));
  await page.getByTestId("composer-editor").click();
  await insertText("Next draft");
  await rs.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft"));
  await rs.waitFor(() => {
    const versions = draftHistory().visibleDraftVersions(
      draftHistory().readDraftVersions(localStorage, isSentMessage),
      scopedThreadKey(draft.threadRef),
    );
    expect(versions).toContainEqual(
      expect.objectContaining({ content: expect.objectContaining({ prompt: "Next draft" }) }),
    );
  });
  await draft.reload();
  holding = false;
  await expect.element(otherVersion.getByText("/side what is this?")).toBeVisible(LATE);
  await rs.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft"));
  await useOtherVersion();
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(draft.threadRef)).toMatchObject({
    prompt: "/side what is this?",
    restoredMessages: [{ approvalId: "held before" }],
  });
  await expect.element(otherVersion.getByText("Next draft")).toBeVisible();
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sent()).toHaveLength(2));
  const { threadId, commandId, messageId } = sent()[0]!;
  expect(sent()[1]).toMatchObject({ threadId, commandId, messageId });
  // The side chat covers the narrow page's composer.
  useRightPanelStore.getState().close(draft.threadRef);
  await expect.element(otherVersion.getByText("Next draft")).toBeVisible();
});

it.each([{ page: "offline" }, { page: "without an answer" }])(
  "a reload $page brings a /side message back, and takes it away once it is known to have arrived",
  async ({ page: state }) => {
    using _uploads = acceptAttachmentUploads();
    const answer = Promise.withResolvers<void>();
    using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => {
      const message = dispatchedCommands().find((command) => command.type === "message.dispatch");
      return Effect.promise(() => answer.promise).pipe(
        Effect.as({ runs: [{ userMessageId: message!.messageId }], messages: [], turnItems: [] }),
      );
    });
    let offline = false;
    await using draft = await renderSideChatDraft(
      `side-reload-${state.replaceAll(" ", "-")}`,
      "full-access",
      {
        acceptCommands: true,
        holdCommand: (command) => command.type === "message.dispatch",
        openSession: (session) =>
          offline
            ? Effect.promise(() => answer.promise).pipe(Effect.as(session))
            : Effect.succeed(session),
      },
    );
    await rs.waitFor(() =>
      expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
    );
    await draft.reload(async () => {
      await rejectPendingCommand("The page is gone.");
      if (state !== "offline") return;
      offline = true;
      dropConnection(
        new ConnectionTransientError({
          reason: "transport",
          detail: "Offline",
        }),
      );
    });
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
    await rs.waitFor(
      () => expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?"),
      7_000,
    );
    await expect.element(page.getByText("/side what is this?")).toBeVisible();
    answer.resolve();
    await rs.waitFor(
      () => expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toEqual([]),
      5_000,
    );
    await expect.element(page.getByText("/side what is this?")).not.toBeAttached();
  },
);

/** Opens a page while another window, with its own memory, sends "/side why?" from the same thread. */
async function renderBesideSender(
  name: string,
  options: Parameters<typeof installFakeEnvironment>[1],
  /** A second message of the sender's. */
  other?: string,
  first = "/side why?",
) {
  const thread = threadWithHistory(name, 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const environment = installFakeEnvironment([thread], options);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const sender = await openDraftTab(threadRef);
  const save = async (key: string, prompt: string) => {
    const kind = prompt.startsWith("/side") ? "side-chat" : "thread";
    const delivery = {
      threadId: kind === "thread" ? thread.id : ThreadId.make(`${name}-${key}-side-chat`),
      forkCommandId: CommandId.make(`${name}-${key}-fork`),
      commandId: CommandId.make(`${name}-${key}-command`),
      messageId: MessageId.make(`${name}-${key}-message`),
    };
    await sender.type(prompt);
    await sender.run("store.clearComposerContent(ref, { savedSend: arg });", {
      kind,
      deliveries: [delivery],
      settings: {
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelectionByProvider: {},
        activeProvider: null,
      },
    });
    return delivery;
  };
  const delivery = await save("first", first);
  const senderPage = Promise.withResolvers<void>();
  const lock = `t3code:saved-send:${delivery.messageId}`;
  void navigator.locks.request(lock, { mode: "shared" }, () => senderPage.promise);
  const otherDelivery = other === undefined ? null : await save("other", other);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  const app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  return {
    threadRef,
    delivery,
    otherDelivery,
    lock,
    /** The sender's page ends before it learns what became of the message. */
    senderCloses: senderPage.resolve,
    senderSettles: () => sender.run<void>("app.settleSavedSend(arg);", delivery.messageId),
    async [Symbol.asyncDispose]() {
      senderPage.resolve();
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
      await closeDraftTabs();
    },
  };
}

it.each([
  { kind: "side", text: "/side why?" },
  { kind: "ordinary", text: "And why?" },
])(
  "a second window shows a $kind message once the first no longer sends it, until that settles",
  async ({ kind, text }) => {
    const asked: unknown[] = [];
    using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, (input) => {
      asked.push(input);
      return Effect.succeed({ runs: [], messages: [], turnItems: [] });
    });
    await using beside = await renderBesideSender(
      `two-windows-${kind}`,
      { acceptCommands: true },
      undefined,
      text,
    );
    await rs.waitFor(async () =>
      expect((await navigator.locks.query()).pending?.map(({ name }) => name)).toContain(
        beside.lock,
      ),
    );
    expect(asked).toEqual([]);
    expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
    beside.senderCloses();
    await expect.element(page.getByText(text)).toBeVisible();
    await beside.senderSettles();
    await expect.element(page.getByText(text)).not.toBeAttached();
    expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
  },
);

it("two /side messages of one thread and another tab's text are all in reach, one after the other", async () => {
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  await using beside = await renderBesideSender(
    "side-two-messages",
    { acceptCommands: true },
    "/side and how?",
  );
  await expect.element(page.getByTestId("composer-editor")).toContainText("/side and how?");
  beside.senderCloses();
  await expect.element(otherVersion.getByText("/side why?")).toBeVisible(LATE);
  const tab = await openDraftTab(beside.threadRef);
  await tab.type("From another tab");
  await tab.save();
  await expect.element(otherVersion.getByText("From another tab", { exact: true })).toBeVisible();

  const sent = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  const send = () => page.getByRole("button", { name: "Submit message", exact: true }).click();
  await send();
  await rs.waitFor(() => expect(sent()).toHaveLength(1));
  useRightPanelStore.getState().close(beside.threadRef);
  // The composer stays empty, so that a second Enter sends nothing.
  expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
  await useOtherVersion();
  await expect.element(page.getByTestId("composer-editor")).toContainText("From another tab");
  await expect.element(otherVersion.getByText("/side why?")).toBeVisible();
  await useOtherVersion();
  expect(savedSends(beside.threadRef)).toMatchObject([
    { deliveries: [beside.delivery], shown: {}, draft: { prompt: "/side why?" } },
  ]);
  await send();
  await rs.waitFor(() => expect(sent()).toHaveLength(2));
  useRightPanelStore.getState().close(beside.threadRef);
  expect(sent()).toMatchObject([
    { messageId: beside.otherDelivery!.messageId },
    { messageId: beside.delivery.messageId },
  ]);
  await expect.element(otherVersion.getByText("From another tab", { exact: true })).toBeVisible();
});

it("typing does not ask the server again about a message that waits", async () => {
  let asked = 0;
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => {
    asked += 1;
    return Effect.succeed({ runs: [], messages: [], turnItems: [] });
  });
  await using beside = await renderBesideSender(
    "side-typing",
    { acceptCommands: true },
    "/side and how?",
  );
  await expect.element(page.getByText("/side and how?")).toBeVisible();
  const { setPrompt } = useComposerDraftStore.getState();
  // The first edit makes the shown one a new message; the other still waits.
  setPrompt(beside.threadRef, "/side and how? T");
  const waits = () => selectSavedSends(beside.threadRef)(useComposerDraftStore.getState());
  await rs.waitFor(() => expect(waits()).toMatchObject([{ deliveries: [beside.delivery] }]));
  await expect.element(page.getByText("/side and how? T")).toBeVisible();
  // The edit asks about the other one once more, in two reads, when its sender is gone.
  const before = asked;
  beside.senderCloses();
  await rs.waitFor(() => expect(asked).toBe(before + 2));
  for (const typed of ["Ty", "Typ", "Typi"]) {
    setPrompt(beside.threadRef, `/side and how? ${typed}`);
    await expect.element(page.getByText(`/side and how? ${typed}`, { exact: true })).toBeVisible();
  }
  expect(asked).toBe(before + 2);
  expect(waits()[0]!.shown).toBeUndefined();
  expect(readComposerDraftPrompt(beside.threadRef)).toBe("/side and how? Typi");
});

it("a second window never shows a /side message that settled before it could hear so", async () => {
  const asked: unknown[] = [];
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, (input) => {
    asked.push(input);
    return Effect.succeed({ runs: [], messages: [], turnItems: [] });
  });
  await using beside = await renderBesideSender("side-settled-unheard", { acceptCommands: true });
  await beside.senderSettles();
  beside.senderCloses();
  await rs.waitFor(
    () => expect(selectSavedSends(beside.threadRef)(useComposerDraftStore.getState())).toEqual([]),
    5_000,
  );
  expect(asked).toEqual([]);
  expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
});

it("a failed /side message stays away when another window settled it meanwhile", async () => {
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  await using beside = await renderBesideSender("side-settled-meanwhile", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  beside.senderCloses();
  await expect.element(page.getByText("/side why?")).toBeVisible();
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await beside.senderSettles();
  await rejectPendingCommand("Not now.");
  const { sendInFlight } = draftSendState(scopedThreadKey(beside.threadRef));
  await rs.waitFor(() => expect(sendInFlight.current).toBe(false));
  await rs.waitFor(() =>
    expect(selectSavedSends(beside.threadRef)(useComposerDraftStore.getState())).toEqual([]),
  );
  expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
});

it("a /side message the server ran for another window is not sent as a new one", async () => {
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  await using beside = await renderBesideSender("side-already-handled", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  beside.senderCloses();
  await expect.element(page.getByText("/side why?")).toBeVisible();
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  const sent = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await rs.waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()).toMatchObject([
    {
      threadId: beside.delivery.threadId,
      commandId: beside.delivery.commandId,
      messageId: beside.delivery.messageId,
    },
  ]);
  const handled = new Error("Command was already handled for another thread.");
  handled.name = "OrchestratorCommandIdConflictError";
  await rejectPendingCommand("Failed to dispatch orchestration V2 command", handled);
  const { sendInFlight } = draftSendState(scopedThreadKey(beside.threadRef));
  await rs.waitFor(() => expect(sendInFlight.current).toBe(false));
  expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
  expect(selectSavedSends(beside.threadRef)(useComposerDraftStore.getState())).toEqual([]);
  // The recovered side chat may still belong to the other window.
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.delete");
});

const sentMessages = () =>
  dispatchedCommands().flatMap((command) => (command.type === "message.dispatch" ? [command] : []));
/** A sent "Ordinary message", whose reply is held. */
const renderOrdinarySend = (name: string, options: { readonly image: boolean }) =>
  renderSideChatDraft(
    name,
    "approval-required",
    { acceptCommands: true, holdCommand: (command) => command.type === "message.dispatch" },
    undefined,
    undefined,
    { prompt: "Ordinary message", ...(options.image ? {} : { image: false }) },
  );
/** A server that started runs for these messages. */
const answerRuns = (messageIds: () => ReadonlyArray<string>) =>
  answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({
      runs: messageIds().map((userMessageId) => ({ userMessageId })),
      messages: [],
      turnItems: [],
    }),
  );
const savedSends = (threadRef: ScopedThreadRef) =>
  selectSavedSends(threadRef)(useComposerDraftStore.getState());

it.each([
  { step: "during its upload", image: true, uploads: false },
  { step: "after its upload", image: true, uploads: true },
  { step: "without an attachment", image: false, uploads: true },
])("a message comes back to send once after a reload $step", async ({ image, uploads }) => {
  const upload = Promise.withResolvers<void>();
  if (uploads) upload.resolve();
  using _uploads = acceptAttachmentUploads(upload.promise);
  using _runs = answerRuns(() => []);
  await using draft = await renderOrdinarySend(`reload-${image}-${uploads}`, { image });
  if (uploads) await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  const [{ deliveries }] = savedSends(draft.threadRef) as [SavedSend];
  await draft.reload(uploads ? undefined : () => upload.reject(new Error("The page is gone.")));
  await rs.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(draft.threadRef)).toMatchObject({
      prompt: "Ordinary message",
      runtimeMode: "approval-required",
      interactionMode: "plan",
      images: image ? [{ name: "shot.png" }] : [],
    }),
  );
  expect(savedSends(draft.threadRef)).toMatchObject([{ kind: "thread", deliveries }]);
  if (!uploads) return;
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(2));
  for (const { threadId, commandId, messageId } of sentMessages()) {
    expect({ threadId, commandId, messageId }).toEqual(deliveries[0]);
  }
});

it("a failed message comes back with an image that still has its preview", async () => {
  using _uploads = acceptAttachmentUploads();
  await using draft = await renderOrdinarySend("failed-image", { image: true });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  // Its row in the timeline goes, and takes the preview it had there with it.
  await rejectPendingCommand("Not now.");
  await rs.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("Ordinary message"));
  const [shot] = useComposerDraftStore.getState().getComposerDraft(draft.threadRef)!.images;
  await expect(fetch(shot!.previewUrl)).resolves.toMatchObject({ ok: true });
});

it.each([
  "started a run",
  "steered a run",
  "waits for approval",
  "waits for approval after its worktree",
  "arrives late",
])("a message does not come back after a reload when it %s", async (how) => {
  using _uploads = acceptAttachmentUploads();
  using _records = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => {
    const [sent] = sentMessages();
    return Effect.succeed({
      runs: how === "started a run" ? [{ userMessageId: sent!.messageId }] : [],
      messages: how === "steered a run" ? [{ id: sent!.messageId }] : [],
      turnItems:
        how === "waits for approval"
          ? [{ type: "system_notice", policyApproval: { sourceCommandId: sent!.commandId } }]
          : how === "waits for approval after its worktree"
            ? [
                {
                  type: "system_notice",
                  policyApproval: { sourceCommandId: `${sent!.commandId}:initial-message` },
                },
              ]
            : [],
    });
  });
  await using draft = await renderOrdinarySend(`arrived-${how.replaceAll(" ", "-")}`, {
    image: false,
  });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await draft.reload();
  if (how === "arrives late") {
    await rs.waitFor(() => expect(savedSends(draft.threadRef)).toMatchObject([{ shown: {} }]));
    const { thread } = draft;
    const item = {
      ...thread.items[0]!,
      id: TurnItemId.make("late"),
      ordinal: thread.items.at(-1)!.ordinal + 1,
      messageId: sentMessages()[0]!.messageId,
    };
    await act(() => publishFakeThread({ ...thread, items: [...thread.items, item] }));
  }
  await rs.waitFor(() => expect(savedSends(draft.threadRef)).toEqual([]));
  expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
});

it("a message that one of two answers finds settles at once", async () => {
  using _uploads = acceptAttachmentUploads();
  using _records = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
    ({ fields }: { readonly fields: ReadonlyArray<string> }) =>
      fields.includes("runs")
        ? Effect.succeed({
            runs: sentMessages().map(({ messageId }) => ({ userMessageId: messageId })),
          })
        : Effect.never,
  );
  await using draft = await renderOrdinarySend("one-answer", { image: false });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await draft.reload();
  // Well before the message would come back without an answer.
  await rs.waitFor(() => expect(savedSends(draft.threadRef)).toEqual([]), 3_000);
  expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
});

it("a message that the thread on screen shows needs no answer", async () => {
  using _uploads = acceptAttachmentUploads();
  using _records = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => Effect.never);
  await using draft = await renderOrdinarySend("live-thread", { image: false });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  const { thread } = draft;
  const item = {
    ...thread.items[0]!,
    id: TurnItemId.make("live"),
    ordinal: thread.items.at(-1)!.ordinal + 1,
    messageId: sentMessages()[0]!.messageId,
  };
  publishFakeThreads([{ ...thread, items: [...thread.items, item] }]);
  await draft.reload();
  await rs.waitFor(() => expect(savedSends(draft.threadRef)).toEqual([]), 3_000);
  expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
});

it("a message that the server ran for another window is done", async () => {
  using _uploads = acceptAttachmentUploads();
  using _runs = answerRuns(() => []);
  await using draft = await renderOrdinarySend("ordinary-conflict", { image: false });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  const handled = new Error("Already handled.");
  handled.name = "OrchestratorCommandIdConflictError";
  await rejectPendingCommand("Failed to dispatch orchestration V2 command", handled);
  await rs.waitFor(() => expect(savedSends(draft.threadRef)).toEqual([]));
  expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
});

it("a /side message is not sent again while the server does not answer", async () => {
  using _uploads = acceptAttachmentUploads();
  let answers = false;
  using _records = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    answers
      ? Effect.succeed({ runs: [], messages: [], turnItems: [] })
      : Effect.fail(new Cause.TimeoutError("No answer.")),
  );
  await using draft = await renderSideChatDraft("side-no-answer", "full-access", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await abandonPendingCommand();
  const backWithIds = () =>
    rs.waitFor(() => expect(savedSends(draft.threadRef)).toMatchObject([{ shown: {} }]));
  await backWithIds();
  const before = dispatchedCommands().length;
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await expect.element(page.getByText("Could not start a side chat.")).toBeVisible();
  await backWithIds();
  // No second side chat either: silence does not mean that the first one is gone.
  expect(dispatchedCommands()).toHaveLength(before);
  answers = true;
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(2));
  const [first, again] = sentMessages();
  const { threadId, commandId, messageId } = first!;
  expect(again).toMatchObject({ threadId, commandId, messageId });
});

it.each([{ late: "arrived" }, { late: "missing" }, { late: "no-thread" }] as const)(
  "a returned /side message comes back again when nothing answers, and a late $late does no harm",
  async ({ late }) => {
    using _uploads = acceptAttachmentUploads();
    const answered = Promise.withResolvers<void>();
    using _reads = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
      ({ threadId }: { readonly threadId: ThreadId }) =>
        Effect.promise(() => answered.promise).pipe(
          Effect.flatMap(() =>
            late === "no-thread"
              ? Effect.fail(threadReadError(threadId, "ProjectionStoreThreadNotFoundError"))
              : Effect.succeed({
                  runs: late === "arrived" ? [{ userMessageId: sentMessages()[0]!.messageId }] : [],
                  messages: [],
                  turnItems: [],
                }),
          ),
        ),
    );
    await using draft = await renderSideChatDraft(`side-reads-hang-${late}`, "full-access", {
      acceptCommands: true,
      holdCommand: (command) => command.type === "message.dispatch",
    });
    await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
    await abandonPendingCommand();
    const deliveries = () => savedSends(draft.threadRef).map((send) => send.deliveries);
    const isBack = () => {
      expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?");
      expect(savedSends(draft.threadRef)).toMatchObject([{ shown: {} }]);
    };
    await rs.waitFor(isBack);
    const before = { commands: dispatchedCommands().length, deliveries: deliveries() };

    const send = () => page.getByRole("button", { name: "Submit message", exact: true }).click();
    const { sendInFlight } = draftSendState(scopedThreadKey(draft.threadRef));
    await send();
    await rs.waitFor(() => expect(sendInFlight.current).toBe(true));
    await rs.waitFor(() => expect(sendInFlight.current).toBe(false), 9_000);
    await rs.waitFor(isBack);
    const unchanged = () =>
      expect({ commands: dispatchedCommands().length, deliveries: deliveries() }).toEqual(before);
    unchanged();

    answered.resolve();
    if (late === "arrived") {
      await rs.waitFor(() => expect(deliveries()).toEqual([]));
      expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
      expect(dispatchedCommands()).toHaveLength(before.commands);
      return;
    }
    // Asked last, so the late answers are in by then.
    await askAboutDelivery(ENVIRONMENT_ID, before.deliveries[0]![0]);
    isBack();
    unchanged();
    await send();
    await rs.waitFor(() => expect(sentMessages()).toHaveLength(2));
    const [first, again] = sentMessages();
    expect(again).toMatchObject({ commandId: first!.commandId, messageId: first!.messageId });
    if (late === "missing") expect(again!.threadId).toBe(first!.threadId);
  },
);

it("a reused side chat is saved before the server hears of it", async () => {
  using _uploads = acceptAttachmentUploads();
  const name = "side-saved-first";
  const unconfirmed: FakeThread = {
    ...threadWithHistory(`${name}-earlier`, 0),
    sideChatOf: ThreadId.make(name),
  };
  const savedAtFork: unknown[] = [];
  await using draft = await renderSideChatDraft(
    name,
    "full-access",
    {
      acceptCommands: true,
      holdCommand: (command) => {
        if (command.type !== "thread.fork") return false;
        savedAtFork.push(storedSends()[0]);
        return false;
      },
    },
    unconfirmed,
  );
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  expect(savedAtFork).toMatchObject([{ threadId: unconfirmed.id, forkCommandId: `${name}-fork` }]);
  expect(savedSends(draft.threadRef)).toEqual([]);
});

it("a message used from the card goes out as a new one once it is edited", async () => {
  using _uploads = acceptAttachmentUploads();
  using _runs = answerRuns(() => []);
  let holding = true;
  await using draft = await renderSideChatDraft("side-card-edited", "full-access", {
    acceptCommands: true,
    holdCommand: (command) => holding && command.type === "message.dispatch",
  });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  draft.store.setPrompt(draft.threadRef, "/side and how?");
  await draft.reload();
  holding = false;
  await expect.element(otherVersion.getByText("/side what is this?")).toBeVisible(LATE);
  await useOtherVersion();
  draft.store.setPrompt(draft.threadRef, "/side what is that?");
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(2));
  const [first, second] = sentMessages();
  expect(second!.commandId).not.toBe(first!.commandId);
  expect(second!.messageId).not.toBe(first!.messageId);
});

it.each([{ used: false }, { used: true }])(
  "a sent message on the card, or used from it ($used), goes once it arrived, and typed text stays",
  async ({ used }) => {
    await using _tabs = closesTabs();
    let arrived: ReadonlyArray<string> = [];
    using _runs = answerRuns(() => arrived);
    await using draft = await renderOrdinarySend(`card-arrives-${used}`, { image: false });
    await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
    await page.getByTestId("composer-editor").click();
    await insertText("Next draft");
    await rs.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft"));
    await draft.reload();
    await expect.element(otherVersion.getByText("Ordinary message")).toBeVisible(LATE);
    if (used) await useOtherVersion();
    const tab = await openDraftTab(draft.threadRef);
    const { messageId } = sentMessages()[0]!;
    arrived = [messageId];
    const item = {
      ...draft.thread.items[0]!,
      id: TurnItemId.make("late"),
      ordinal: 99,
      messageId,
    };
    await act(() =>
      publishFakeThread({
        ...draft.thread,
        items: [...draft.thread.items, item],
      }),
    );
    await rs.waitFor(() => expect(savedSends(draft.threadRef)).toEqual([]));
    if (used) {
      expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
      await expect.element(otherVersion.getByText("Next draft")).toBeVisible();
    } else {
      await rs.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft"));
      await expect.element(otherVersion).not.toBeAttached();
    }
    await rs.waitFor(async () => expect(await tab.text()).toBe("Next draft"));
    expect(await tab.offered()).toBeNull();
    expect(storedSends()).toEqual([]);
  },
);

const OFFERED_IF_MISSING =
  "Your new draft was kept. If the message did not arrive, it will be offered above the composer.";
it("a failed message is offered beside a new draft only once the server was asked", async () => {
  const answer = Promise.withResolvers<void>();
  using _runs = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.promise(() => answer.promise).pipe(Effect.as({ runs: [], messages: [], turnItems: [] })),
  );
  await using draft = await renderOrdinarySend("failed-beside-draft", { image: false });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  draft.store.setPrompt(draft.threadRef, "Next draft");
  await rejectPendingCommand("Not now.");
  const notice = page.getByRole("dialog").filter({ hasText: OFFERED_IF_MISSING });
  await expect.element(notice.getByText("Message not sent")).toBeVisible();
  await expect.element(notice.getByText(OFFERED_IF_MISSING)).toBeVisible();
  // It may have arrived. Offered now, the user would send it a second time.
  expect(savedSends(draft.threadRef)).toMatchObject([{ status: "unconfirmed" }]);
  await expect.element(otherVersion).not.toBeAttached();
  answer.resolve();
  await expect.element(otherVersion.getByText("Ordinary message")).toBeVisible();
  expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft");
  expect(savedSends(draft.threadRef)).toMatchObject([
    { deliveries: [{ messageId: sentMessages()[0]!.messageId }], status: "returned" },
  ]);
});

it("the notice of a failure does not promise the card for a message that arrived", async () => {
  const arrived: string[] = [];
  using _runs = answerRuns(() => arrived);
  await using draft = await renderOrdinarySend("failed-but-arrived", { image: false });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  draft.store.setPrompt(draft.threadRef, "Next draft");
  arrived.push(sentMessages()[0]!.messageId);
  await rejectPendingCommand("Not now.");
  await expect.element(page.getByText(OFFERED_IF_MISSING)).toBeVisible();
  await rs.waitFor(() => expect(savedSends(draft.threadRef)).toEqual([]));
  await expect.element(otherVersion).not.toBeAttached();
});

it("a message that another tab sends again leaves the composer until the server was asked", async () => {
  await using _tabs = closesTabs();
  let answer = Promise.resolve();
  let questions = 0;
  using _runs = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => {
    questions += 1;
    return Effect.promise(() => answer).pipe(Effect.as({ runs: [], messages: [], turnItems: [] }));
  });
  await using draft = await renderOrdinarySend("sent-again-elsewhere", { image: false });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await rejectPendingCommand("Not now.");
  const prompt = () => readComposerDraftPrompt(draft.threadRef);
  await rs.waitFor(() => expect(prompt()).toBe("Ordinary message"));
  // That this page asked once already must not stop it from asking again.
  await rs.waitFor(() => expect(questions).toBe(2));
  const asked = Promise.withResolvers<void>();
  answer = asked.promise;
  const tab = await openDraftTab(draft.threadRef);
  const [{ deliveries }] = savedSends(draft.threadRef) as [SavedSend];
  await tab.run(
    `app.returnSavedSend(arg[0].messageId);
    store.clearComposerContent(ref, { savedSend: { kind: "thread", deliveries: arg, settings: {
      runtimeMode: "approval-required", interactionMode: "default", modelSelectionByProvider: {},
      activeProvider: null } } });`,
    deliveries,
  );
  await rs.waitFor(() => expect(prompt()).toBe(""), 3_000);
  expect(savedSends(draft.threadRef)).toMatchObject([{ status: "unconfirmed", deliveries }]);
  asked.resolve();
  await rs.waitFor(() => expect(prompt()).toBe("Ordinary message"), 3_000);
});

it.each([
  { how: "without room to save it", notice: /Copy the failed message to send it again/ },
  { how: "without an answer or room", notice: /^Your new draft was kept\.$/ },
])(
  "the notice does not promise the card for a message that failed $how",
  async ({ how, notice }) => {
    using _runs = answerRuns(() => []);
    await using draft = await renderSideChatDraft(
      `notice-${how.replaceAll(" ", "-")}`,
      "full-access",
      { acceptCommands: true, holdCommand: (command) => command.type === "message.dispatch" },
      undefined,
      () => {
        rs.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
          throw new DOMException("full", "QuotaExceededError");
        });
      },
      { prompt: "Ordinary message", image: false },
    );
    try {
      await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
      draft.store.setPrompt(draft.threadRef, "Next draft");
      await (how === "without an answer or room"
        ? abandonPendingCommand()
        : rejectPendingCommand("Not now."));
      await expect.element(page.getByText(notice)).toBeVisible();
      await expect.element(page.getByText(/it will be offered/)).not.toBeAttached();
    } finally {
      rs.restoreAllMocks();
    }
  },
);

it("a message on the card is shown with a permission that was narrowed meanwhile", async () => {
  using _runs = answerRuns(() => []);
  await using draft = await renderSideChatDraft(
    "card-narrowed",
    "full-access",
    { acceptCommands: true, holdCommand: (command) => command.type === "message.dispatch" },
    undefined,
    undefined,
    { prompt: "Ordinary message", image: false },
  );
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  draft.store.setPrompt(draft.threadRef, "Next draft");
  await rejectPendingCommand("Not now.");
  await expect.element(otherVersion.getByText("Ordinary message")).toBeVisible(LATE);
  publishFakeThreads([{ ...draft.thread, shell: { runtimeMode: "approval-required" } }]);
  await useOtherVersion();
  await expect.element(page.getByRole("button", { name: "Permissions: Supervised" })).toBeVisible();
  // Its plan mode is its own.
  expect(savedSends(draft.threadRef)).toMatchObject([
    { shown: {}, draft: { interactionMode: "plan", runtimeMode: "full-access" } },
  ]);
});

it("a message is one run through a database error, a rejection and a retry", async () => {
  using _uploads = acceptAttachmentUploads();
  using _runs = answerRuns(() => []);
  await using draft = await renderOrdinarySend("ordinary-retries", { image: false });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  const { commandId, messageId } = sentMessages()[0]!;
  const fail = (name: string) => {
    const answer = new Error("Not now.");
    answer.name = name;
    // As a send that first makes a worktree wraps it.
    const cause = new Error("Thread launch failed during dispatch-message.", { cause: answer });
    cause.name = "ThreadLaunchError";
    return rejectPendingCommand("Failed to dispatch orchestration V2 command", cause);
  };
  await fail("OrchestratorDispatchError");
  await rs.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("Ordinary message"));
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(2));
  await fail("OrchestratorCommandPreviouslyRejectedError");
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(3));
  expect(sentMessages()).toMatchObject([
    { commandId, messageId },
    { commandId, messageId },
    { commandId: `${commandId}~1`, messageId },
  ]);
  // Saved, or a reload would send it under the refused id.
  expect(savedSends(draft.threadRef)).toMatchObject([
    { deliveries: [{ commandId: `${commandId}~1`, messageId }] },
  ]);
});

it.each([{ typed: false }, { typed: true }])(
  "a failed answer to a plan comes back with its ids, typed text or not ($typed)",
  async ({ typed }) => {
    using _runs = answerRuns(() => []);
    const name = `plan-answer-${typed}`;
    const { id: threadId, runs } = threadWithHistory(name, 1);
    await using draft = await renderSideChatDraft(
      name,
      "full-access",
      { acceptCommands: true, holdCommand: (command) => command.type === "message.dispatch" },
      undefined,
      undefined,
      {
        prompt: "Keep it smaller",
        image: false,
        plans: [
          {
            id: PlanId.make(`${name}-plan`),
            threadId,
            runId: runs[0]!.id,
            nodeId: NodeId.make(`${name}-node`),
            kind: "proposed_plan",
            status: "active",
            markdown: "# Plan",
          },
        ],
      },
    );
    await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
    const { commandId, messageId } = sentMessages()[0]!;
    expect(savedSends(draft.threadRef)).toMatchObject([
      { deliveries: [{ commandId, messageId }], draft: { prompt: "Keep it smaller" } },
    ]);
    if (typed) draft.store.setPrompt(draft.threadRef, "Next draft");
    await abandonPendingCommand();
    // Its text once went without a word when another draft had the composer.
    if (typed) {
      await expect.element(otherVersion.getByText("Keep it smaller")).toBeVisible(LATE);
      expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft");
      await useOtherVersion();
    }
    await rs.waitFor(() =>
      expect(readComposerDraftPrompt(draft.threadRef)).toBe("Keep it smaller"),
    );
    expect(savedSends(draft.threadRef)).toMatchObject([
      { deliveries: [{ commandId, messageId }], shown: {} },
    ]);
  },
);

const CODEX_WITH_THREE = {
  ...CODEX_PROVIDER,
  models: [
    ...CODEX_PROVIDER.models,
    { ...CODEX_PROVIDER.models[0]!, slug: "gpt-5.3", name: "GPT-5.3" },
  ].map((model) => ({
    ...model,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    },
  })),
};
const codex = (model: string, effort?: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model,
  ...(effort && { options: [{ id: "reasoningEffort", value: effort }] }),
});
const claude = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-4-6",
};
it.each(
  (["side", "ordinary", "plan"] as const).flatMap((kind) =>
    (["a failure", "a reload"] as const).flatMap((after) =>
      [
        { pick: "another model of its provider", sent: codex("gpt-5.5"), picked: codex("gpt-5.3") },
        // The composer forgets a pick once the thread has it, and then shows the thread's.
        { pick: "the thread's own model", sent: codex("gpt-5.5"), picked: codex("gpt-5.4") },
        {
          pick: "the thread's own model, its provider off",
          sent: claude,
          picked: codex("gpt-5.4"),
        },
        { pick: "another provider's model", sent: codex("gpt-5.5"), picked: claude },
        {
          pick: "other options of its model",
          sent: codex("gpt-5.5", "high"),
          picked: codex("gpt-5.5", "low"),
        },
      ].map((picks) => ({ kind, after, ...picks })),
    ),
  ),
)(
  "a $kind message that came back after $after goes out with $pick",
  async ({ kind, after, pick, sent, picked }) => {
    using _records = answerRuns(() => []);
    const name = `pick-${kind}-${after}-${pick}`.replaceAll(/[^a-z]+/g, "-");
    const { id: threadId, runs } = threadWithHistory(name, 1);
    const prompt = kind === "side" ? "/side why?" : "Why?";
    let holding = true;
    const off = pick.endsWith("off");
    await using draft = await renderSideChatDraft(
      name,
      "approval-required",
      {
        acceptCommands: true,
        holdCommand: (command) => holding && command.type === "message.dispatch",
        providers: [CODEX_WITH_THREE, CLAUDE_PROVIDER],
      },
      undefined,
      undefined,
      {
        prompt,
        image: false,
        model: sent,
        ...(kind === "plan" && {
          plans: [
            {
              id: PlanId.make(`${name}-plan`),
              threadId,
              runId: runs[0]!.id,
              nodeId: NodeId.make(`${name}-node`),
              kind: "proposed_plan",
              status: "active",
              markdown: "# Plan",
            },
          ],
        }),
      },
    );
    await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
    expect(sentMessages()[0]).toMatchObject({ modelSelection: sent });
    if (after === "a failure") await rejectPendingCommand("Not now.");
    else await draft.reload();
    holding = false;
    await rs.waitFor(() => expect(savedSends(draft.threadRef)).toMatchObject([{ shown: {} }]));
    expect(readComposerDraftPrompt(draft.threadRef)).toBe(prompt);
    if (off)
      await act(() =>
        publishServerConfig({
          providers: makeServerConfig([CODEX_WITH_THREE, { ...CLAUDE_PROVIDER, enabled: false }])
            .providers,
        }),
      );

    const { store, threadRef } = draft;
    store.setModelSelection(threadRef, picked, { explicit: true, replaceOptions: true });
    if (picked.model === "gpt-5.4") {
      const pickedNow = useComposerDraftStore.getState().getComposerDraft(threadRef)!;
      store.releaseModelSelection(
        threadRef,
        pickedNow.modelSelectionByProvider[picked.instanceId]!,
      );
    }
    store.setRuntimeMode(threadRef, "full-access");
    if (kind !== "plan") store.setInteractionMode(threadRef, "default");
    // Still the message that came back.
    expect(savedSends(threadRef)).toMatchObject([{ shown: {} }]);
    const before = dispatchedCommands().length;
    await page.getByRole("button", { name: "Submit message", exact: true }).click();
    await rs.waitFor(() => expect(sentMessages()).toHaveLength(2));
    const [first, second] = sentMessages();
    expect(second).toMatchObject({ messageId: first!.messageId, modelSelection: picked });
    // The thread, and a side chat of it, has full access and chat mode of its own.
    expect(
      dispatchedCommands()
        .slice(before)
        .filter(
          ({ type }) =>
            type === "thread.runtime-mode.set" || type === "thread.interaction-mode.set",
        )
        .filter(
          (command) =>
            !("runtimeMode" in command && command.runtimeMode === "full-access") &&
            !("interactionMode" in command && command.interactionMode === "default"),
        )
        .map((command) => command.type),
    ).toEqual(kind === "plan" ? expect.any(Array) : []);
  },
);

/** A draft whose first message, `text`, is on its way in a launch that waits for an answer. */
async function renderNewThreadSend(name: string, options: { readonly elsewhere?: true } = {}) {
  // Wide enough for the sidebar.
  const resized = await resizeWindow(1400, 900);
  const other = threadWithHistory(`${name}-other`, 1);
  const environment = installFakeEnvironment([other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    planModeEnabled: true,
  });
  const draftId = DraftId.make(`draft-${name}`);
  const threadId = ThreadId.make(`thread-${name}`);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, threadId);
  const text = `Start ${name}`;
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });
  store.setRuntimeMode(draftId, "approval-required");
  store.setPrompt(draftId, text);
  const launches: OrchestrationV2ThreadLaunchInput[] = [];
  let answer = Promise.withResolvers<Error>();
  const launch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    (input: OrchestrationV2ThreadLaunchInput) => {
      launches.push(input);
      return Effect.promise(() => answer.promise).pipe(Effect.flatMap(Effect.fail));
    },
  );
  const open = (path: string) => getRouter(createMemoryHistory({ initialEntries: [path] }));
  let router = open(`/draft/${draftId}`);
  await router.load();
  // AppRoot brings its own router.
  let app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await expect.element(page.getByTestId("composer-editor")).toContainText(text);
  const submit = () => page.getByRole("button", { name: "Submit message", exact: true }).click();
  await submit();
  await rs.waitFor(() => expect(launches).toHaveLength(1), 5_000);
  const fail = async (cause: string, details: { readonly threadIdTaken?: true } = {}) => {
    const waiting = answer;
    answer = Promise.withResolvers<Error>();
    const receipt = new Error("Not now.");
    receipt.name = cause;
    const step = new Error("Thread launch failed during create-thread.", { cause: receipt });
    step.name = "ThreadLaunchError";
    const { commandId, projectId } = launches.at(-1)!;
    waiting.resolve(
      new OrchestrationV2ThreadLaunchError({
        commandId,
        projectId,
        message: "Failed to launch thread",
        cause: step,
        ...details,
      }),
    );
    await Promise.resolve();
  };
  return {
    draftId,
    threadId,
    threadRef,
    text,
    store,
    launches,
    submit,
    fail,
    saved: () => Object.values(useComposerDraftStore.getState().savedSendsByThreadKey).flat(),
    /** Waits for the app to open the started thread, however long the server takes to answer. */
    async opened() {
      const path = `/${ENVIRONMENT_ID}/${threadId}`;
      if (router.state.location.pathname === path) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      const stop = router.subscribe("onResolved", ({ toLocation }) => {
        if (toLocation.pathname === path) resolve();
      });
      await promise.finally(stop);
    },
    /** The server has the thread with this message. */
    publishThread() {
      const thread = threadWithHistory(threadId, 1);
      publishFakeThreads([other, thread]);
    },
    /** Starts a page from what this one saved; on another thread's page with `elsewhere`. */
    async reload() {
      window.dispatchEvent(new Event("beforeunload"));
      const stored = { ...localStorage };
      await fail("The page is gone.");
      const { sendInFlight } = draftSendState(scopedThreadKey(threadRef));
      await rs.waitFor(() => expect(sendInFlight.current).toBe(false));
      await app[Symbol.asyncDispose]();
      localStorage.clear();
      for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
      await useComposerDraftStore.persist.rehydrate();
      router = open(options.elsewhere ? `/${ENVIRONMENT_ID}/${other.id}` : `/draft/${draftId}`);
      await router.load();
      app = await render(<AppRoot router={router} />, { router: false });
    },
    async [Symbol.asyncDispose]() {
      try {
        // Some cases finish as soon as a retry starts. Settle it while this app still
        // owns the toast provider, or its failure can appear on the next test's page.
        await fail("The page is gone.");
        await rs.waitFor(() => {
          for (const { threadId } of launches) {
            const ref = threadId ? scopeThreadRef(ENVIRONMENT_ID, threadId) : threadRef;
            expect(draftSendState(scopedThreadKey(ref)).sendInFlight.current).toBe(false);
          }
        });
        toastManager.close();
      } finally {
        await app[Symbol.asyncDispose]();
        launch[Symbol.dispose]();
        environment[Symbol.dispose]();
        await resized[Symbol.asyncDispose]();
      }
    },
  };
}
/** The server's answer to a read that failed, for this reason. */
function threadReadError(threadId: ThreadId, reason: string) {
  const cause = Object.assign(new Error(reason), { name: reason });
  return new OrchestrationV2GetThreadProjectionError({
    threadId,
    message: "Failed to load",
    cause,
  });
}
/** What the server says of a thread: gone, or there with these messages. */
const answerThread = (messageIds: () => ReadonlyArray<string> | null) =>
  answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
    ({ threadId }: { readonly threadId: ThreadId }) => {
      const ids = messageIds();
      return ids === null
        ? Effect.fail(threadReadError(threadId, "ProjectionStoreThreadNotFoundError"))
        : Effect.succeed({
            runs: ids.map((userMessageId) => ({ userMessageId })),
            messages: [],
            turnItems: [],
          });
    },
  );
const ids = ({ threadId, commandId, initialMessage }: OrchestrationV2ThreadLaunchInput) => ({
  threadId,
  commandId,
  messageId: initialMessage?.messageId,
});

it("a new thread's message comes back to its draft after a reload, and starts one thread", async () => {
  using _threads = answerThread(() => null);
  await using send = await renderNewThreadSend("reload");
  await send.reload();
  await expect.element(page.getByTestId("composer-editor")).toContainText(send.text);
  expect(send.store.getDraftSession(send.draftId)).toMatchObject({
    threadId: send.threadId,
    promotedTo: null,
  });
  expect(useComposerDraftStore.getState().getComposerDraft(send.draftId)).toMatchObject({
    prompt: send.text,
    runtimeMode: "approval-required",
  });
  await send.submit();
  await rs.waitFor(() => expect(send.launches).toHaveLength(2));
  expect(ids(send.launches[1]!)).toEqual(ids(send.launches[0]!));
  expect(send.launches[0]!.threadId).toBe(send.threadId);
});

it.each([{ typed: "" }, { typed: "Next step" }])(
  "a reload opens the thread a draft started, with what was typed since ($typed)",
  async ({ typed }) => {
    const messageIds: string[] = [];
    using _threads = answerThread(() => messageIds);
    await using send = await renderNewThreadSend(`arrived-${typed.length}`);
    messageIds.push(send.launches[0]!.initialMessage!.messageId!);
    if (typed) send.store.setPrompt(send.draftId, typed);
    await send.reload();
    // The list of threads is not here yet, but the server says that it has the message.
    await send.opened();
    await rs.waitFor(() => expect(send.saved()).toEqual([]));
    expect(readComposerDraftPrompt(send.threadRef)).toBe(typed);
    expect(useComposerDraftStore.getState().getDraftSession(send.draftId)).toBeNull();
    expect(send.launches).toHaveLength(1);
  },
);

it("a new thread's message comes back to a draft that is not open", async () => {
  using _threads = answerThread(() => null);
  await using send = await renderNewThreadSend("elsewhere", { elsewhere: true });
  await send.reload();
  await rs.waitFor(() => expect(readComposerDraftPrompt(send.draftId)).toBe(send.text), 5_000);
  // The sidebar lists it.
  await expect.element(page.getByText(send.text).first()).toBeVisible();
});

it("a new thread starts once through a database error, a rejection and a retry", async () => {
  using _threads = answerThread(() => null);
  await using send = await renderNewThreadSend("errors");
  await send.fail("OrchestratorDispatchError");
  await rs.waitFor(() => expect(readComposerDraftPrompt(send.draftId)).toBe(send.text));
  await send.submit();
  await rs.waitFor(() => expect(send.launches).toHaveLength(2));
  await send.fail("OrchestratorCommandPreviouslyRejectedError");
  await rs.waitFor(() => expect(send.launches).toHaveLength(3));
  const first = ids(send.launches[0]!);
  expect(send.launches.map(ids)).toEqual([
    first,
    first,
    { ...first, commandId: `${first.commandId}~1` },
  ]);
});

it("a launch that fails after the server has the message opens the thread", async () => {
  const messageIds: string[] = [];
  using _threads = answerThread(() => messageIds);
  await using send = await renderNewThreadSend("error-after-save");
  messageIds.push(send.launches[0]!.initialMessage!.messageId!);
  await send.fail("OrchestratorProjectionError");
  await send.opened();
  expect(readComposerDraftPrompt(send.threadRef)).toBe("");
  expect(send.launches).toHaveLength(1);
});

it.each([{ reads: "hang" }, { reads: "fail" }])(
  "a taken thread id gives the message back as it was when the reads $reads",
  async ({ reads }) => {
    using _threads = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
      ({ threadId }: { readonly threadId: ThreadId }) =>
        reads === "hang"
          ? Effect.never
          : Effect.fail(threadReadError(threadId, "ProjectionStoreReadError")),
    );
    await using send = await renderNewThreadSend(`taken-reads-${reads}`);
    await send.fail("OrchestratorThreadAlreadyExistsError", { threadIdTaken: true });
    const { sendInFlight } = draftSendState(scopedThreadKey(send.threadRef));
    await rs.waitFor(() => expect(sendInFlight.current).toBe(false), 9_000);
    expect(readComposerDraftPrompt(send.draftId)).toBe(send.text);
    await send.submit();
    await rs.waitFor(() => expect(send.launches).toHaveLength(2));
    expect(ids(send.launches[1]!)).toEqual(ids(send.launches[0]!));
  },
);

it("a taken thread id that already holds this message opens the thread and settles the message", async () => {
  const messageIds: string[] = [];
  using _threads = answerThread(() => messageIds);
  await using send = await renderNewThreadSend("taken-arrived");
  messageIds.push(send.launches[0]!.initialMessage!.messageId!);
  let cameBack = false;
  const stop = useComposerDraftStore.subscribe(() => {
    cameBack ||= readComposerDraftPrompt(send.draftId) !== "";
  });
  using _stop = { [Symbol.dispose]: stop };
  await send.fail("OrchestratorThreadAlreadyExistsError", { threadIdTaken: true });
  await send.opened();
  expect(send.saved()).toEqual([]);
  expect(readComposerDraftPrompt(send.threadRef)).toBe("");
  expect(cameBack).toBe(false);
});

it.each([{ exists: false }, { exists: true }])(
  "a taken thread id gives a new one only when that thread is gone (exists: $exists)",
  async ({ exists }) => {
    using _threads = answerThread(() => (exists ? ["another window's message"] : null));
    await using send = await renderNewThreadSend(`taken-${exists}`);
    await send.fail("OrchestratorThreadAlreadyExistsError", { threadIdTaken: true });
    if (exists) {
      // The text goes to that thread's composer, for the user to compare.
      await send.opened();
      expect(readComposerDraftPrompt(send.threadRef)).toBe(send.text);
      // Sent there, it is the same message still.
      expect(send.saved()).toMatchObject([{ deliveries: [ids(send.launches[0]!)] }]);
      return;
    }
    await rs.waitFor(() => expect(readComposerDraftPrompt(send.draftId)).toBe(send.text));
    await send.submit();
    await rs.waitFor(() => expect(send.launches).toHaveLength(2));
    const [first, second] = send.launches.map(ids);
    expect(second!.threadId).not.toBe(first!.threadId);
    expect(second).toMatchObject({
      messageId: first!.messageId,
      commandId: `${first!.commandId}~1`,
    });
  },
);

it("signing out during a send forgets the message with the machine's drafts", async () => {
  using _threads = answerThread(() => null);
  await using send = await renderNewThreadSend("signed-out");
  // What removing the machine runs.
  clearComposerDraftsEnvironment(ENVIRONMENT_ID);
  expect(send.saved()).toEqual([]);
  expect(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).not.toContain(send.text);
  await send.fail("The machine is gone.");
  const { sendInFlight } = draftSendState(scopedThreadKey(send.threadRef));
  await rs.waitFor(() => expect(sendInFlight.current).toBe(false));
  expect(send.saved()).toEqual([]);
  // The notice has the only copy left.
  const copy = page.getByRole("button", { name: "Copy message", exact: true });
  await expect.element(copy).toBeVisible();
  await expect.element(page.getByText(/new draft was kept/)).not.toBeAttached();
  using write = rs.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await copy.click();
  await rs.waitFor(() => expect(write).toHaveBeenCalledWith(send.text));
  window.dispatchEvent(new Event("beforeunload"));
  expect(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).not.toContain(send.text);
});

it("/fork from the command menu leaves a draft with an image alone, as sending /fork does", async () => {
  await using _window = await resizeWindow(1400, 900);
  const thread = threadWithHistory("fork-attachments", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await editor.click();
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  document.activeElement!.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("/fork");
  await page.getByText("/fork", { exact: true }).last().click();

  await expect
    .poll(() => dispatchedCommands().filter((command) => command.type === "thread.fork"), {
      timeout: 1_000,
    })
    .toHaveLength(0);
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
});

it("picks the highlighted suggestion by keyboard and pointer, and forgets the highlight when the search changes", async () => {
  const thread = threadWithHistory("file-suggestions", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const answerQuery = Promise.withResolvers<void>();
  using _search = answerRpc(WS_METHODS.projectsSearchEntries, ({ query }: { query: string }) =>
    Effect.promise(async () => {
      if (query) await answerQuery.promise;
      const paths = query ? ["c.ts", "d.ts"] : ["a.ts", "b.ts", "c.ts", "d.ts"];
      return { entries: paths.map((path) => ({ path, kind: "file" })), truncated: false };
    }),
  );
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await editor.click();
  // Enter inserts the row the editor names, so it must be the one shown as selected.
  const expectHighlighted = (file: string) =>
    rs.waitFor(() => {
      const named = within(document.body)
        .getByRole("textbox", { name: `Message ${thread.title}` })
        .getAttribute("aria-activedescendant");
      const selected = document.querySelectorAll(
        '[data-composer-command-drawer] [role="option"][aria-selected="true"]',
      );
      expect([...selected].map((row) => [row.id, row.textContent])).toEqual([[named, file]]);
    });

  await insertText("@");
  await expectHighlighted("a.ts");
  await pressKeys("{ArrowUp}{ArrowUp}{ArrowDown}{ArrowUp}");
  await expectHighlighted("c.ts");
  await pressKeys("{Enter}");
  await rs.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe("[c.ts](c.ts) "));

  await insertText("@");
  await expectHighlighted("a.ts");
  await page.getByRole("option", { name: "c.ts" }).hover();
  await expectHighlighted("c.ts");
  // The old results stay up until the new search answers.
  await insertText("t");
  await expectHighlighted("a.ts");
  await pressKeys("{Backspace}");
  await expectHighlighted("a.ts");
  await insertText("t");
  answerQuery.resolve();
  await expectHighlighted("c.ts");
  await page.getByRole("option", { name: "d.ts" }).click();
  await rs.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toBe("[c.ts](c.ts) [d.ts](d.ts) "),
  );
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await rs.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await rs.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await rs.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await rs.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await rs.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await rs.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies selected Markdown and user context chips in a thread pop-out", async () => {
  const baseThread = threadWithHistory("copy-popout", 1);
  const messageContext = buildMessageContext({
    terminalContexts: [
      {
        id: "term-popout-1",
        threadId: baseThread.id,
        createdAt: "2026-01-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "echo popout-context-ok",
      },
    ],
    reviewComments: [],
    previewAnnotations: [],
  })!;
  const terminalRecord = messageContext.records[0]!;
  const userMessageText = `Check ${formatComposerContextReference(terminalRecord)} please`;
  const firstUserItem = baseThread.items[0]!;
  const thread = {
    ...baseThread,
    items: [
      firstUserItem.type === "user_message"
        ? { ...firstUserItem, text: userMessageText, context: messageContext }
        : firstUserItem,
      ...baseThread.items.slice(1),
    ],
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await rs.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);

  // Context chips were dropped because the handler read the main window's empty selection.
  window.getSelection()?.removeAllRanges();
  const userParagraph = await rs.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find(
      (p) => p.textContent?.includes("Check") && p.textContent?.includes("please"),
    );
    expect(match).toBeDefined();
    return match!;
  });
  const userRange = popout.createRange();
  userRange.selectNodeContents(userParagraph);
  selection.removeAllRanges();
  selection.addRange(userRange);
  const userClipboardData = new DataTransfer();
  userParagraph.dispatchEvent(
    new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData: userClipboardData,
    }),
  );

  expect(userClipboardData.getData("text/plain")).toBe(userMessageText);
  // Chips are buttons, which the rich text copy drops as controls.
  const pasted = new DOMParser().parseFromString(
    userClipboardData.getData("text/html"),
    "text/html",
  );
  expect(pasted.body.textContent).toBe(`Check ${terminalRecord.label} please`);
  expect(pasted.querySelector("button, svg")).toBeNull();
  expect(
    decodeComposerContextFragment(userClipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))
      ?.records,
  ).toEqual([terminalRecord]);
});

it("accepts a suggested prompt when clicking the Tab hint", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-desktop-suggestion", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId: thread.runs[0]!.id, text: "Run the checks" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  await page.viewport(1280, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeFocused();
  await expect.element(editor).toHaveText("Run the checks");
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  await using _window = await resizeWindow(390, 844);
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = rs.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveText("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveText("Check the touch composer tests");
  await asLocator(editor).click();
  await pressKeys("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await rs.waitFor(() =>
    expect(within(document.body).getByTestId("composer-editor").textContent).toBe(""),
  );

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveText("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await asLocator(editor).click();
  await insertText("extract this OLD please");
  const selectText = (start: number, end: number) => {
    const textbox = within(document.body).getByRole("textbox", { name: `Message ${thread.title}` });
    const text = textbox.querySelector("p")!.firstChild!;
    document.getSelection()!.setBaseAndExtent(text, start, text, end);
    document.dispatchEvent(new Event("selectionchange"));
  };
  selectText("extract this ".length, "extract this OLD".length);

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    within(document.body)
      .getByRole("textbox", { name: `Message ${thread.title}` })
      .dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(
      page.getByRole("button", {
        name: "Preview /tmp/Fight Night Round 3 (USA).7z",
      }),
    )
    .toBeVisible();
  await pressKeys("{Enter}");
  await rs.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await asLocator(editor).click();
  await insertText("check this please");
  selectText("check this ".length, "check this ".length);
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await rs.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = rs.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(
      page.getByRole("button", {
        name: "Preview /tmp/Fight Night Round 3 (USA).7z",
      }),
    )
    .not.toBeAttached();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  await using _window = await resizeWindow(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await rs.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")?.textContent).toContain("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

function ObservedActivity({ threadId }: { threadId: ThreadId }) {
  const { activity } = useOperatorPresenceSnapshot(
    window,
    scopeThreadRef(ENVIRONMENT_ID, threadId),
    PROJECT_ID,
    "observer",
  );
  return <output aria-label={`${threadId} activity`}>{JSON.stringify(activity ?? null)}</output>;
}

it("reports what the user views to its own thread only", async () => {
  const history = threadWithHistory("viewed", 1);
  const { threadId, runId, startedAt, completedAt, updatedAt } = history.items[0]!;
  const thread: FakeThread = {
    ...history,
    items: [
      ...history.items,
      {
        id: TurnItemId.make("viewed-plan"),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt,
        completedAt,
        updatedAt,
        type: "proposed_plan",
        planId: PlanId.make("viewed-plan"),
        markdown: "# Fixture plan\n\nKeep the layout.",
        streaming: false,
      },
    ],
  };
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread, threadWithHistory("elsewhere", 1)]);
  using _linkedThread = answerRpc(WS_METHODS.peerLinksSubscribeThread, () => {
    const { data } = appAtomRegistry.get(environmentThreadDetails.stateAtom(ref));
    const projection = Option.getOrThrow(data);
    return Stream.concat(
      Stream.make(
        {
          kind: "snapshot",
          snapshotSequence: 1,
          projection: {
            ...projection,
            thread: { ...projection.thread, id: ThreadId.make("linked"), title: "Linked thread" },
          },
        },
        { kind: "synchronized" },
      ),
      Stream.never,
    );
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await using _window = await resizeWindow(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("viewed: question 0")).toBeVisible();
  await using observers = await render(
    <>
      <ObservedActivity threadId={thread.id} />
      <ObservedActivity threadId={ThreadId.make("elsewhere")} />
    </>,
    // Observes the app's document from outside its router.
    { router: false },
  );
  await page.getByTestId("composer-editor").click();

  const panel = useRightPanelStore.getState();
  const surface = "[data-right-panel-surface-content]";
  const views = [
    // The press also focuses the timeline around the plan, which must not replace it.
    { target: "[data-timeline-row-kind='proposed-plan'] h3", activity: { kind: "plan" } },
    { target: "[data-message-role='user']", activity: { kind: "history" } },
    {
      open: () =>
        panel.openLinkedThread(ref, {
          viaEnvironmentId: ENVIRONMENT_ID,
          environmentId: EnvironmentId.make("linked-environment"),
          threadId: ThreadId.make("linked"),
          label: "Linked",
          title: "Linked thread",
        }),
      target: `${surface} [data-message-role='user']`,
      activity: null,
    },
    { target: `${surface} [data-timeline-row-kind='proposed-plan'] h3`, activity: null },
  ];
  for (const { open, target, activity } of views) {
    if (open) await act(open);
    const element = await rs.waitFor(() => {
      const found = document.querySelector(target);
      expect(found).toBeVisible();
      return found!;
    });
    await asLocator(element).click();
    await act(() => {});
    expect(within(observers.container).getByLabelText("viewed activity").textContent).toContain(
      JSON.stringify(activity),
    );
    expect(within(observers.container).getByLabelText("elsewhere activity").textContent).toContain(
      "null",
    );
  }
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await using _window = await resizeWindow(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const leftDeletedThread = Promise.withResolvers<string>();
  await using _app = await openApp(deletedPath, ({ history }) => {
    const unsubscribe = history.subscribe(() => {
      if (history.location.pathname === deletedPath) return;
      unsubscribe();
      leftDeletedThread.resolve(history.location.pathname);
    });
  });

  expect(await leftDeletedThread.promise).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  await using _window = await resizeWindow(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${delegated.id}`);

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /))
    .toHaveText("From Render scenarios", { timeout: 5_000 });
});

it.each([
  ["its file finishes uploading", true],
  ["the thread's earlier command is answered", false],
])("a sent message keeps its prompt in the saved draft until %s", async (_until, hasFile) => {
  const thread = threadWithHistory(hasFile ? "thread-56383" : "thread-behind-command", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = rs.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await asLocator(editor).click();
  if (hasFile) {
    const input = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const files = new DataTransfer();
    files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
    input!.files = files.files;
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("build.log").first()).toBeVisible();
    await asLocator(editor).click();
  }
  await insertText("Summarise the slowest steps");
  await pressKeys("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await rs.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await using _tabs = closesTabs();
  const reloaded = await openDraftTab(threadRef);
  await reloaded.run(
    "for (const [name, value] of arg) sessionStorage.setItem(name, value);",
    Object.entries(sessionStorage),
  );
  await reloaded.act("reload");
  // Once the server says that it is not there.
  await reloaded.run(
    "for (const { deliveries } of store.savedSendsByThreadKey[key]) app.returnSavedSend(deliveries[0].messageId);",
  );
  expect(await reloaded.text()).toContain("Summarise the slowest steps");
});

it("recovers a saved voice recording from IndexedDB when reloaded mid-upload", async () => {
  const thread = threadWithHistory("thread-voice-reload", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const recording = new File([new Uint8Array(32_044)], "recording-1700000000000.wav", {
    type: "audio/wav",
  });
  saveVoiceRecording(recording);
  using _cleanup = { [Symbol.dispose]: () => forgetVoiceRecording(recording.name) };
  await rs.waitFor(async () =>
    expect(
      await readVoiceRecording({ name: recording.name, sizeBytes: recording.size }),
    ).not.toBeNull(),
  );

  useComposerDraftStore.getState().addFiles(threadRef, [
    {
      type: "file",
      id: "voice-reload-1",
      name: recording.name,
      mimeType: "audio/wav",
      sizeBytes: recording.size,
      file: recording,
    },
  ]);
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  // Draft sync can defer showing the saved version while the page has recent input.
  await rs.waitFor(() => {
    const hydrated = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
    expect(hydrated && composerFileNeedsReattach(hydrated)).toBe(true);
  });

  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await rs.waitFor(() => {
    const recovered = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
    expect(recovered?.file).toBeInstanceOf(File);
    expect(recovered?.uploadedAttachmentId).toBe("upload-1");
  });
  await expect.element(page.getByText("Attach again")).not.toBeAttached();
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await using _window = await resizeWindow(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${alpha.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await rs.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await asLocator(betaRow).click();
  await rs.waitFor(() => expect(app.router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeFocused();

  await asLocator(betaRow).click();
  await expect.element(editor).toBeFocused();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await using _window = await resizeWindow(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${beta.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await rs.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeFocused();

  await asLocator(betaRow).click();
  await expect.element(editor).toBeFocused();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  within(document.body).getByTestId("composer-editor").addEventListener("keydown", recordKey);
  await pressKeys("{F2}");
  within(document.body).getByTestId("composer-editor").removeEventListener("keydown", recordKey);
  await rs.waitFor(() =>
    expect(document.activeElement).toBe(
      document.querySelector(`[data-sidebar-row="${betaKey}"] input`),
    ),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});
it("Send in a tab whose draft was sent elsewhere sends nothing and says so", async () => {
  const thread = threadWithHistory("thread-two-tabs-send", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await asLocator(editor).click();
  await insertText("Fix the build");
  window.dispatchEvent(new Event("beforeunload"));
  await using _tabs = closesTabs();
  const other = await openDraftTab(threadRef);
  expect(await other.text()).toBe("Fix the build");
  // Nothing changes here while a menu is open, so this tab still shows the text, like one that slept.
  const menu = document.body.appendChild(document.createElement("p"));
  menu.role = "menu";
  using _menu = { [Symbol.dispose]: () => menu.remove() };
  await other.send();
  await rs.waitFor(() => expect(Object.values(localStorage).join()).not.toContain("Fix the build"));
  await expect.element(editor).toContainText("Fix the build");

  const sent = () => dispatchedCommands().filter(({ type }) => type === "message.dispatch");
  await pressKeys("{Enter}");
  const notice = page.getByText("Nothing was sent.", { exact: false });
  await expect.element(notice).toBeVisible();
  expect(
    within(document.body)
      .getByText("Nothing was sent.", { exact: false })
      .closest('[role="status"]'),
  ).not.toBeNull();
  menu.remove();
  await expect.element(editor).toHaveText("");
  await expect.element(editor).toBeFocused();
  await pressKeys("{Enter}");
  expect(sent()).toEqual([]);

  // The next message is sent once, and a second Enter sends nothing.
  await insertText("Run the tests");
  await expect.element(notice).not.toBeAttached();
  await pressKeys("{Enter}");
  await rs.waitFor(() => expect(sent()).toHaveLength(1));
  await pressKeys("{Enter}");
  await expect.element(editor).toHaveText("");
  expect(sent()).toHaveLength(1);
});

it("a draft that two tabs changed shows both texts, to use or to discard", async () => {
  const thread = threadWithHistory("thread-two-tabs-card", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await using _tabs = closesTabs();
  const first = await openDraftTab(threadRef);
  const second = await openDraftTab(threadRef);

  // An unused composer takes over what another tab wrote, but not while a character is composed.
  await asLocator(editor).click();
  within(document.body)
    .getByTestId("composer-editor")
    .dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  await first.type("From the first tab");
  // The other unused tab has it, so this one heard of it too.
  await rs.waitFor(async () => expect(await second.text()).toBe("From the first tab"));
  await expect.element(editor).toHaveText("");
  within(document.body)
    .getByTestId("composer-editor")
    .dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  await expect.element(editor).toContainText("From the first tab");

  // All three change it before any of them saves.
  await insertText(", and here");
  await Promise.all([second.type("From the second tab"), first.type("From the first tab, more")]);
  await second.save();
  await first.save();
  await expect.element(editor).toContainText("From the first tab, and here");
  window.dispatchEvent(new Event("beforeunload"));
  const card = page.getByRole("region", { name: "Another version of this draft" });
  await expect.element(card.getByText("From the first tab, more")).toBeVisible();
  await expect.element(editor).toContainText("From the first tab, and here");

  await card.getByRole("button", { name: "Use this version" }).click();
  await expect.element(editor).toContainText("From the first tab, more");
  // What was here is kept, and the newest of the others is offered.
  await expect.element(card.getByText("From the first tab, and here")).toBeVisible();
  for (const text of ["From the first tab, and here", "From the second tab"]) {
    await expect.element(card.getByText(text)).toBeVisible();
    await card.getByRole("button", { name: "Discard" }).click();
    // Without the app's styles the dialog's layers overlap, so a pointer cannot reach the button.
    const confirm = page.getByRole("alertdialog").getByRole("button", { name: "Discard" });
    await expect.element(confirm).toBeAttached();
    (
      within(within(document.body).getByRole("alertdialog")).getByRole("button", {
        name: "Discard",
      }) as HTMLElement
    ).click();
    await expect.element(confirm).not.toBeAttached();
  }
  await expect.element(card).not.toBeAttached();
  await expect.element(editor).toContainText("From the first tab, more");
});

const goal = { objective: "Ship it", status: "paused" } as const;
const comesBack = (ref: ScopedThreadRef) =>
  rs.waitFor(() => expect(readComposerDraftPrompt(ref)).toBe("/side what is this?"));
const followThreadModes = (ref: ScopedThreadRef) => {
  const store = useComposerDraftStore.getState();
  store.setRuntimeMode(ref, null);
  store.setInteractionMode(ref, null);
};

it("clearing a goal uses the thread’s permissions, plan mode and model while /side is shown", async () => {
  using _uploads = acceptAttachmentUploads();
  using _messages = answerRuns(() => []);
  await using draft = await renderSideChatDraft("side-goal", "approval-required", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch" && command.text !== "/goal clear",
  });
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  draft.store.setRuntimeMode(draft.threadRef, "full-access");
  // Release a matching pick as reconciliation would. The returned message retains its model.
  const own = draft.store.getComposerDraft(draft.threadRef)!;
  draft.store.releaseModelSelection(
    draft.threadRef,
    own.modelSelectionByProvider[own.activeProvider!]!,
  );
  draft.store.setInteractionMode(draft.threadRef, null);
  await rejectPendingCommand("Not now.");
  await comesBack(draft.threadRef);
  expect(shownSendSettings(useComposerDraftStore.getState(), draft.threadRef)).toMatchObject({
    interactionMode: "plan",
    modelSelectionByProvider: { codex: { model: "gpt-5.5" } },
  });
  publishFakeThreads([{ ...threadWithHistory("side-goal", 1), shell: { goal } }]);
  const before = dispatchedCommands().length;
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await rs.waitFor(() => expect(sentMessages().map((c) => c.text)).toContain("/goal clear"));
  expect(dispatchedCommands().slice(before)).toMatchObject([
    { type: "message.dispatch", modelSelection: { model: "gpt-5.4" } },
  ]);
});

it("a returned /side message follows a narrower thread mode from another client", async () => {
  using _uploads = acceptAttachmentUploads();
  using _messages = answerRuns(() => []);
  let hold = true;
  await using draft = await renderSideChatDraft(
    "side-narrow",
    "full-access",
    { acceptCommands: true, holdCommand: (command) => hold && command.type === "message.dispatch" },
    undefined,
    followThreadModes,
  );
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await rejectPendingCommand("Not now.");
  await comesBack(draft.threadRef);
  // From the phone. A side chat forked now would copy this mode; the fake one always says full access.
  publishFakeThreads([
    { ...threadWithHistory("side-narrow", 1), shell: { runtimeMode: "approval-required" } },
  ]);
  await expect.element(page.getByRole("button", { name: "Permissions: Supervised" })).toBeVisible();
  hold = false;
  const before = dispatchedCommands().length;
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(2));
  expect(dispatchedCommands().slice(before)).toContainEqual(
    expect.objectContaining({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" }),
  );
});

it("clearing a goal respects a narrower thread mode received after /side returns", async () => {
  using _uploads = acceptAttachmentUploads();
  using _messages = answerRuns(() => []);
  await using draft = await renderSideChatDraft(
    "side-goal-narrowed",
    "full-access",
    {
      acceptCommands: true,
      holdCommand: (command) =>
        command.type === "message.dispatch" && command.text !== "/goal clear",
    },
    undefined,
    followThreadModes,
  );
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await rejectPendingCommand("Not now.");
  await comesBack(draft.threadRef);
  publishFakeThreads([
    {
      ...threadWithHistory("side-goal-narrowed", 1),
      shell: { runtimeMode: "approval-required", goal },
    },
  ]);
  await expect.element(page.getByRole("button", { name: "Permissions: Supervised" })).toBeVisible();
  const before = dispatchedCommands().length;
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await rs.waitFor(() => expect(sentMessages().map((c) => c.text)).toContain("/goal clear"));
  expect(dispatchedCommands().slice(before)).toMatchObject([
    { type: "message.dispatch", modelSelection: { model: "gpt-5.5" } },
  ]);
});

it("the user's pending pick of another provider survives a failed /side message", async () => {
  using _uploads = acceptAttachmentUploads();
  using _messages = answerRuns(() => []);
  const stop = subscribeComposerDraftModelReconciliation({
    registry: appAtomRegistry,
    threadShellAtom: environmentThreadShells.threadShellAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    shellStateAtom: environmentShell.stateAtom,
    pendingThreadIdsAtom: threadEnvironment.pendingThreadIdsAtom,
  });
  try {
    await using draft = await renderSideChatDraft(
      "side-pick",
      "full-access",
      {
        acceptCommands: true,
        providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
        holdCommand: (command) => command.type === "message.dispatch",
      },
      undefined,
      // Sent on the thread's own model.
      (ref) =>
        useComposerDraftStore
          .getState()
          .setModelSelection(
            ref,
            { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            { explicit: true, replaceOptions: true },
          ),
    );
    await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
    draft.store.setModelSelection(
      draft.threadRef,
      { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-4-6" },
      { explicit: true, replaceOptions: true },
    );
    expect(draft.store.getComposerDraft(draft.threadRef)?.activeProvider).toBe("claudeAgent");
    await rejectPendingCommand("Not now.");
    await comesBack(draft.threadRef);
    expect(
      shownSendSettings(useComposerDraftStore.getState(), draft.threadRef)?.activeProvider,
    ).toBe("claudeAgent");
    // The user drops the message and carries on in the thread.
    draft.store.setPrompt(draft.threadRef, "carry on");
    const now = draft.store.getComposerDraft(draft.threadRef);
    expect(now?.activeProvider).toBe("claudeAgent");
  } finally {
    stop();
  }
});

it("an ordinary retry honors the permission picked on a second page", async () => {
  using _messages = answerRuns(() => []);
  let hold = true;
  await using draft = await renderSideChatDraft(
    "ordinary-second",
    "full-access",
    {
      acceptCommands: true,
      holdCommand: (command) => hold && command.type === "message.dispatch",
    },
    undefined,
    undefined,
    { prompt: "ordinary", image: false },
  );
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await rejectPendingCommand("Not now.");
  await rs.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("ordinary"));
  window.dispatchEvent(new Event("beforeunload"));
  const other: typeof import("~/composerDraftStore") =
    // @ts-expect-error A separate module gives this page its own memory.
    await import("../composerDraftStore?window=settings");
  await other.useComposerDraftStore.persist.rehydrate();
  const [saved] = other.selectSavedSends(draft.threadRef)(other.useComposerDraftStore.getState());
  other.returnSavedSend(savedSendId(saved!));
  other.useComposerDraftStore.getState().setRuntimeMode(draft.threadRef, "approval-required");
  window.dispatchEvent(new StorageEvent("storage", { key: COMPOSER_DRAFT_STORAGE_KEY }));
  await expect.element(page.getByRole("button", { name: "Permissions: Supervised" })).toBeVisible();
  hold = false;
  const before = dispatchedCommands().length;
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(2));
  expect(dispatchedCommands().slice(before)).toContainEqual(
    expect.objectContaining({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" }),
  );
});

it.each([
  { state: "waits for the agent", status: "pending", steerUnsent: true },
  { state: "was not confirmed by the agent", status: "cancelled" },
])(
  "a steer that $state has arrived, and does not come back",
  async ({ state: _state, ...item }) => {
    let steer: unknown = null;
    using _records = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
      Effect.succeed({ runs: [], messages: [], turnItems: steer ? [steer] : [] }),
    );
    await using draft = await renderSideChatDraft(
      `steer-${item.status}`,
      "full-access",
      { acceptCommands: true, holdCommand: (command) => command.type === "message.dispatch" },
      undefined,
      undefined,
      { prompt: "steer it", image: false },
    );
    await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
    const { messageId } = sentMessages()[0]!;
    steer = { type: "user_message", inputIntent: "steer", messageId, ...item };
    await draft.reload();
    // The thread shows it, with a notice when it needs another message; its own ids would not run.
    await rs.waitFor(() => expect(savedSends(draft.threadRef)).toEqual([]));
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
  },
);

it("a returned message survives a page that dies at the first key of an edit", async () => {
  using _messages = answerRuns(() => []);
  await using draft = await renderSideChatDraft(
    "dies-at-edit",
    "full-access",
    { acceptCommands: true, holdCommand: (command) => command.type === "message.dispatch" },
    undefined,
    undefined,
    { prompt: "ordinary", image: false },
  );
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await rejectPendingCommand("Not now.");
  await rs.waitFor(() => expect(savedSends(draft.threadRef)).toMatchObject([{ shown: {} }]));
  await page.getByTestId("composer-editor").click();
  await insertText("!");
  await rs.waitFor(() => expect(savedSends(draft.threadRef)).toEqual([]));
  expect(readComposerDraftPrompt(draft.threadRef)).toContain("!");
  const next: typeof import("~/composerDraftStore") =
    // @ts-expect-error A separate module is a new page over the same storage.
    await import("../composerDraftStore?window=after-crash");
  await next.useComposerDraftStore.persist.rehydrate();
  // The edit is saved a little later, in the write that ends the message. Until then it is there.
  const { getState } = next.useComposerDraftStore;
  const kept = [
    getState().getComposerDraft(draft.threadRef)?.prompt,
    ...next
      .selectSavedSends(draft.threadRef)(getState())
      .map((send) => send.draft.prompt),
  ];
  expect(kept.filter(Boolean)).toHaveLength(1);
  expect(kept.join()).toContain("ordinary");
});

it("a returned message keeps its permission on a provider that does not offer it", async () => {
  using _messages = answerRuns(() => []);
  let hold = true;
  await using draft = await renderSideChatDraft(
    "provider-permissions",
    "approval-required",
    {
      acceptCommands: true,
      providers: [{ ...CODEX_PROVIDER, supportedRuntimeModes: ["auto", "full-access"] }],
      holdCommand: (command) => hold && command.type === "message.dispatch",
    },
    undefined,
    undefined,
    { prompt: "ordinary", image: false },
  );
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await rejectPendingCommand("Not now.");
  await rs.waitFor(() => expect(savedSends(draft.threadRef)).toMatchObject([{ shown: {} }]));
  await expect.element(page.getByRole("button", { name: "Permissions: Supervised" })).toBeVisible();
  hold = false;
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(2));
  expect(
    dispatchedCommands().flatMap((command) =>
      command.type === "thread.runtime-mode.set" ? [command.runtimeMode] : [],
    ),
  ).toEqual(["approval-required", "approval-required"]);
});

it("refining a plan leaves a mode picked meanwhile alone", async () => {
  const name = "refine-picks";
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(name));
  const { runs } = threadWithHistory(name, 1);
  let picked = false;
  await using _draft = await renderSideChatDraft(
    name,
    "full-access",
    {
      acceptCommands: true,
      holdCommand: (command) => {
        // The user picks Build while the thread is being set to plan for this message.
        if (command.type === "thread.interaction-mode.set") {
          picked = true;
          useComposerDraftStore.getState().setInteractionMode(threadRef, "default");
        }
        return false;
      },
    },
    undefined,
    undefined,
    {
      prompt: "Shorter, please",
      image: false,
      plans: [
        {
          id: PlanId.make(`${name}-plan`),
          threadId: threadRef.threadId,
          runId: runs[0]!.id,
          nodeId: NodeId.make(`${name}-node`),
          kind: "proposed_plan",
          status: "active",
          markdown: "# Plan",
        },
      ],
    },
  );
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  expect(sentMessages()[0]).toMatchObject({ text: expect.stringContaining("Shorter, please") });
  expect(picked).toBe(true);
  await rs.waitFor(() => expect(savedSends(threadRef)).toEqual([]));
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.interactionMode).toBe(
    "default",
  );
});

it("only a local permission pick after return can override the current thread mode", async () => {
  using _messages = answerRuns(() => []);
  await using draft = await renderSideChatDraft(
    "local-override",
    "full-access",
    { acceptCommands: true, holdCommand: (command) => command.type === "message.dispatch" },
    undefined,
    undefined,
    { prompt: "ordinary", image: false },
  );
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await rejectPendingCommand("Not now.");
  await rs.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("ordinary"));
  const publish = (runtimeMode: RuntimeMode) =>
    publishFakeThreads([{ ...threadWithHistory("local-override", 1), shell: { runtimeMode } }]);
  const supervised = page.getByRole("button", { name: "Permissions: Supervised" });

  const chooseFull = async () => {
    await supervised.click();
    await page.getByRole("menuitemradio", { name: "Full access" }).click();
    await rs.waitFor(() =>
      expect(
        shownSendSettings(useComposerDraftStore.getState(), draft.threadRef, "approval-required")
          ?.runtimeMode,
      ).toBe("full-access"),
    );
    await expect.element(supervised).not.toBeAttached();
  };
  publish("approval-required");
  await chooseFull();
  publish("auto-accept-edits");
  await expect
    .element(page.getByRole("button", { name: "Permissions: Auto-accept edits" }))
    .toBeVisible();
  publish("approval-required");
  await expect.element(supervised).toBeVisible();
  await chooseFull();
  const before = dispatchedCommands().length;
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => expect(sentMessages()).toHaveLength(2));
  expect(dispatchedCommands().slice(before)).toContainEqual(
    expect.objectContaining({ type: "thread.runtime-mode.set", runtimeMode: "full-access" }),
  );
  // An exception ends with the page it was picked in.
  await rejectPendingCommand("Not now.");
  await rs.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("ordinary"));
  await chooseFull();
  await draft.close();
  expect(
    shownSendSettings(useComposerDraftStore.getState(), draft.threadRef, "approval-required")
      ?.runtimeMode,
  ).toBe("approval-required");
});

it("a confirmed sidebar rename shows the new title while the server is saving it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("rename-pending", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.metadata.update",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const row = await rs.waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      `[role="button"][data-sidebar-row="${threadKey}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  });
  await asLocator(page.elementLocator(row)).click();
  await pressKeys("{F2}");
  const input = await rs.waitFor(() => {
    const element = document.querySelector<HTMLInputElement>(
      `[data-sidebar-row="${threadKey}"] input`,
    );
    expect(element).not.toBeNull();
    expect(document.activeElement).toBe(element);
    return element!;
  });
  await asLocator(page.elementLocator(input)).fill("Deployment tasks");
  await pressKeys("{Enter}");
  await rs.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.metadata.update"),
  );

  await rs.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${threadKey}"] input`)).toBeNull(),
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).toContain(
    "Deployment tasks",
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).not.toContain(
    thread.title,
  );
});

it("/fork in an embedded side chat forks from its last completed response", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-fork", 1);
  const sideChat = { ...threadWithHistory("side-fork", 1), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  await expect.element(page.getByText(`Answer 0 for ${sideChat.id}.`)).toBeVisible();

  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  await asLocator(sideEditor).click();
  await insertText("/fork");
  await pressKeys("{Enter}");
  await rs.waitFor(() => {
    expect(
      dispatchedCommands().find((command) => command.type === "thread.fork"),
      "side chat /fork dispatches thread.fork",
    ).toEqual(
      expect.objectContaining({
        sourceThreadId: sideChat.id,
        sourcePoint: { type: "run", runId: sideChat.runs[0]!.id },
      }),
    );
  });
  await expect
    .element(
      page.getByRole("textbox", {
        name: `Message ${sideChat.title} fork`,
        exact: true,
      }),
    )
    .toBeVisible();
  expect(readComposerDraftPrompt(sideChatRef)).toBe("");
});

it("a quote a fork inherited from a side chat opens on the reply in the fork", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-quoted", 1);
  const history = threadWithHistory("side-quoted", 2);
  const quote = serializeAssistantCitation({
    version: 1,
    environmentId: ENVIRONMENT_ID,
    threadId: history.id,
    messageId: MessageId.make("side-quoted-assistant-0"),
    text: "Answer 0",
    start: 0,
    end: 8,
    prefix: "",
    suffix: " for side-quoted.",
  });
  const sideChat = {
    ...history,
    sideChatOf: parent.id,
    items: history.items.map((item) =>
      item.id === "side-quoted-user-1" && item.type === "user_message"
        ? { ...item, text: `${quote} Explain this part` }
        : item,
    ),
  };
  const fork = { ...threadWithHistory("fork-quoted", 0), items: sideChat.items };
  using _environment = installFakeEnvironment([parent, sideChat, fork]);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${fork.id}`);

  await page.getByRole("link", { name: "Go to quoted response: Answer 0" }).click();

  await rs.waitFor(() => expect(app.router.state.location.hash).toContain("assistant-citation="));
  expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${fork.id}`);
  await rs.waitFor(() =>
    expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(
      "Answer 0 for side-quoted.",
    ),
  );
});

it("a model picked for an existing thread reaches the server before any message is sent", async () => {
  const stored = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const thread = { ...threadWithHistory("thread-model-pick", 1), modelSelection: stored };
  const aliasThread = {
    ...threadWithHistory("thread-model-alias", 1),
    modelSelection: { ...stored, model: "gpt-5-codex" },
  };
  using _environment = installFakeEnvironment([thread, aliasThread], { acceptCommands: true });
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText("Answer 0 for thread-model-pick.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await rs.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    ]),
  );

  // A thread stored under an alias keeps its options when its canonical model is picked.
  await pressKeys("{Escape}");
  await app.router.navigate({ href: `/${ENVIRONMENT_ID}/${aliasThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-model-alias.")).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await rs.waitFor(() =>
    expect(modelSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: aliasThread.id, modelSelection: stored }),
    ),
  );
});

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** A Claude thread whose 250k-token context went cold long ago, with its native thread kept for handoff. */
function coldClaudeThread(threadId = "thread-claude") {
  const thread = threadWithHistory(threadId, 3, {
    instanceId: CLAUDE,
    model: "claude-opus-4-6",
  });
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-claude"),
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE,
    providerSessionId: null,
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: { driver: CLAUDE_DRIVER, nativeId: "native-claude", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 3,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: { usedTokens: 250_000, maxTokens: 1_000_000 },
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  return { ...thread, providerThreads: [providerThread] };
}

it("sends a Codex follow-up on a cold Claude thread without compacting first", async () => {
  const thread = coldClaudeThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 2 for ${thread.id}.`)).toBeVisible();
  const compactAndSend = page.getByRole("button", { name: "Compact and send" });
  await expect.element(compactAndSend).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  // The picker lists only the active provider's models until you search.
  await typeKeys(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  await expect.element(compactAndSend).not.toBeAttached();
  // Picking a model leaves the composer's settings menu open.
  await pressKeys("{Escape}");

  const editor = page.getByTestId("composer-editor");
  await asLocator(editor).click();
  await typeKeys(editor, "keep going");
  await pressKeys("{Enter}");

  const messages = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch"
        ? [{ text: command.text, instanceId: command.modelSelection?.instanceId }]
        : [],
    );
  const sent = { text: "keep going", instanceId: CODEX_PROVIDER.instanceId };
  await rs.waitFor(() => expect(messages()).toContainEqual(sent));
  expect(messages()).toEqual([sent]);
});

it("thread details drop Claude's limit when Codex is picked, before any message is sent", async () => {
  const thread = coldClaudeThread("thread-context-meter");
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`, () =>
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      threadDetailsItems: { context: true },
    }),
  );
  const toggleDetails = page.getByRole("button", { name: "Toggle thread details panel" });
  await toggleDetails.click();
  const claudeContext = page.getByText("250k / 1m", { exact: true });
  await expect.element(claudeContext).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  await typeKeys(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  // Using the picker dismissed the details popover.
  await pressKeys("{Escape}");
  await expect.element(toggleDetails).toHaveAttribute("aria-pressed", "false");
  await toggleDetails.click();
  await expect.element(page.getByText("Local checkout", { exact: true })).toBeVisible();
  await expect.element(claudeContext).not.toBeAttached();
});

async function openBootstrapThread(codex: Record<string, unknown>) {
  const thread = { ...threadWithHistory("thread-bootstrap", 0), title: "New thread" };
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([thread], { providers: [codex, CLAUDE_PROVIDER], acceptCommands: true }),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  return stack.move();
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeAttached();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeAttached();

  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await asLocator(editor).click();
  await pressKeys("hello{Enter}");
  await rs.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ instanceId: CLAUDE_PROVIDER.instanceId }),
      }),
    ),
  );
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
});

it("folds large logs containing thread links in both focused and redirected pastes", async () => {
  const thread = threadWithHistory("paste-thread-link", 1);
  using _environment = installFakeEnvironment([thread]);
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await asLocator(editor).click();
  const log = "retrying build job\n".repeat(2_000);
  const pasteLog = (target: Element, environment: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      `see https://app.t3.codes/threads/${environment}/${thread.id}\n${log}`,
    );
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  };
  const editorElement = within(document.body).getByTestId("composer-editor");
  pasteLog(editorElement, ENVIRONMENT_ID);
  await expect.element(editor.getByText("pasted-text.txt")).toBeVisible();
  editorElement.blur();
  pasteLog(document.body, "unavailable");
  await expect.element(editor.getByText("pasted-text-2.txt")).toBeVisible();
  expect(editorElement.textContent).not.toContain("retrying build job");
});

// ChatView calls this once per render, so its calls count the screen's renders.
rs.mock("~/components/ChatView.logic", () => {
  const logic = rs.requireActual<typeof import("~/components/ChatView.logic")>(
    "~/components/ChatView.logic",
  );
  return { ...logic, deriveTimelineWorking: rs.fn(logic.deriveTimelineWorking) };
});

it("a tool call's start and finish reach the timeline without rendering the chat screen", async () => {
  const history = threadWithHistory("tools", 1);
  const run = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = {
    ...history,
    runs: [run],
    pendingBackgroundTasks: [
      {
        kind: "monitor" as const,
        taskId: "pull-request-watch:github.com/example/repo#1",
        description: "Watching pull request #1",
      },
    ],
  };
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await expect.element(page.getByText(/Watching pull request #1/)).toBeVisible();
  const command = (id: string, ordinal: number, status: "running" | "completed") =>
    pushThreadEvent({
      id: EventId.make(`event-${id}-${status}`),
      type: "turn-item.updated",
      threadId: thread.id,
      occurredAt: thread.items[0]!.updatedAt,
      payload: {
        ...thread.items[0]!,
        id: TurnItemId.make(id),
        ordinal,
        status,
        completedAt: status === "completed" ? thread.items[0]!.updatedAt : null,
        type: "command_execution",
        input: id === "warm-up" ? "pwd" : `ls ${id}`,
        output: "",
        exitCode: status === "completed" ? 0 : null,
      } as never,
    } as never);

  const items = environmentThreadDetails.quietVisibleTurnItemsAtom(
    scopeThreadRef(ENVIRONMENT_ID, thread.id),
  );
  // The subscription delivers events asynchronously. Flush React's work for each batch
  // before resetting or reading the render count.
  const deliver = (last: string, send: () => void) =>
    act(async () => {
      const delivered = Promise.withResolvers<void>();
      const unsubscribe = appAtomRegistry.subscribe(items, (rows) => {
        if (rows.some(({ item }) => item.id === last && item.status === "completed")) {
          delivered.resolve();
        }
      });
      try {
        send();
        await delivered.promise;
      } finally {
        unsubscribe();
      }
    });
  await deliver("warm-up", () => {
    command("warm-up", 2, "running");
    command("warm-up", 2, "completed");
  });
  await expect.element(page.getByText("Ran pwd")).toBeVisible();
  const renders = rs.mocked(deriveTimelineWorking);
  renders.mockClear();

  await deliver("second", () => {
    for (const [index, id] of ["first", "second"].entries()) {
      command(id, index + 3, "running");
      command(id, index + 3, "completed");
    }
  });
  await expect.element(page.getByText("Ran ls")).toBeVisible();
  expect(renders, "ChatView rendered for a tool status change").not.toHaveBeenCalled();
});

// regression: #65493
it("opening the sidebar sheet with its shortcut closes the composer model picker", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-65493", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(700, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  const search = page.getByPlaceholder("Search models...");
  const beforeFocus = document.activeElement;
  await asLocator(trigger).hover();
  await expect.element(search).toBeAttached();
  await expect.element(search).not.toBeVisible();
  expect(isModelPickerOpen()).toBe(false);
  expect(document.activeElement).toBe(beforeFocus);
  const preparedInput = document.querySelector('input[placeholder="Search models..."]');
  await commands.pointerDown();
  try {
    await expect.element(search).toBeVisible();
    expect(document.querySelector('input[placeholder="Search models..."]')).toBe(preparedInput);
    // In a short window the menu can open under the mouse before release.
    await page.getByRole("option").first().hover({ force: true });
  } finally {
    await commands.pointerUp();
  }
  await expect.element(search).toBeFocused();

  await pressKeys("{ControlOrMeta>}b{/ControlOrMeta}");
  await rs.waitFor(() =>
    expect(document.querySelector('[data-mobile="true"][data-open]')).not.toBeNull(),
  );
  await expect.element(search).not.toBeAttached();
});

it("offers Cite after a touch long press and follows selection handle changes", async () => {
  await page.viewport(1100, 780);
  const thread = threadWithHistory("touch-selection", 1);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const answer = page.getByText("Answer 0 for touch-selection.");
  await expect.element(answer).toBeVisible();
  const reply = within(document.body).getByText("Answer 0 for touch-selection.");
  const selection = window.getSelection()!;
  const touch = { pointerType: "touch", isPrimary: true, bubbles: true, cancelable: true };
  reply.dispatchEvent(new PointerEvent("pointerdown", touch));
  selection.setBaseAndExtent(reply.firstChild!, 0, reply.firstChild!, 6);
  const menu = new PointerEvent("contextmenu", touch);
  reply.dispatchEvent(menu);
  reply.dispatchEvent(new PointerEvent("pointercancel", touch));
  // Android Chrome shows its Copy bar only when the page leaves this event alone.
  expect(menu.defaultPrevented).toBe(false);
  const cite = page.getByRole("button", { name: "Cite selection in composer" });
  await expect.element(cite).toBeVisible();

  // Chromium moves the selection handles without delivering mouseup.
  const changed = new Promise<void>((resolve) => {
    document.addEventListener("selectionchange", () => resolve(), { once: true });
  });
  selection.extend(reply.firstChild!, 12);
  await changed;
  // Android Chrome sends another contextmenu when the handle is let go.
  reply.dispatchEvent(new PointerEvent("contextmenu", { bubbles: true, cancelable: true }));
  await expect.element(cite).toBeVisible();
  await cite.click();
  await expect.element(page.getByLabel("Comment on selected text")).toBeFocused();
  await expect.element(page.getByText("Answer 0 for", { exact: true })).toBeVisible();
});

it("the Cite shortcut quotes HTML preview text when the last input in the chat was a click", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("cite-preview", 1);
  const reply = thread.items[1]!;
  const html =
    injectHtmlRenderBootstrap(`<!doctype html><html><body style="margin:0;font:20px sans-serif"><span>Revenue</span><script>
    parent.postMessage({ loaded: true }, "*");
    addEventListener("message", ({ data }) => {
      if (data.params?.shortcuts?.some(({ key }) => key === "u")) parent.postMessage({ canCite: true }, "*");
    });
  </script></body></html>`);
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({
      // The open comment swallows the query the app adds to the URL.
      relativeUrl: `data:text/html,${encodeURIComponent(`${html}${HTML_RENDER_SELECTION_SCRIPT}<!--`)}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    }),
  );
  using _environment = installFakeEnvironment(
    [
      {
        ...thread,
        items: [
          thread.items[0]!,
          {
            id: TurnItemId.make("cite-preview-render"),
            threadId: thread.id,
            runId: reply.runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: reply.startedAt,
            completedAt: reply.completedAt,
            updatedAt: reply.updatedAt,
            type: "dynamic_tool",
            toolName: "mcp__t3-code__html_render",
            input: { title: "Chart", height: 200 },
            output: {
              structuredContent: {
                htmlRender: { attachmentId: "cite-preview.html", title: "Chart", height: 200 },
              },
              content: [],
            },
          },
          { ...reply, ordinal: 2 },
        ],
      },
    ],
    {
      keybindings: [
        ...DEFAULT_RESOLVED_KEYBINDINGS,
        {
          command: "chat.citeSelection",
          shortcut: {
            key: "u",
            ctrlKey: true,
            shiftKey: true,
            altKey: false,
            metaKey: false,
            modKey: false,
          },
        },
      ],
    },
  );
  let loaded = false;
  let canCite = false;
  const listener = new AbortController();
  using _listener = { [Symbol.dispose]: () => listener.abort() };
  window.addEventListener(
    "message",
    ({ data }) => {
      loaded ||= data?.loaded === true;
      canCite ||= data?.canCite === true;
    },
    { signal: listener.signal },
  );
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const chart = page.getByTitle("Chart");
  await expect.element(chart).toBeAttached();
  // The frame loads lazily, once it is on screen.
  within(document.body).getByTitle("Chart").scrollIntoView();
  await rs.waitFor(() => expect(loaded).toBe(true));
  await page.getByText("ran the tests").click();
  await chart.dblclick({ position: { x: 20, y: 10 } });
  await expect
    .element(page.getByRole("button", { name: "Cite selection in composer" }))
    .toBeVisible();
  await rs.waitFor(() => expect(canCite).toBe(true));

  const windowFocused = new Promise((resolve) =>
    window.addEventListener("focus", resolve, { once: true }),
  );
  const chord = { modifiers: 10, key: "U", code: "KeyU", windowsVirtualKeyCode: 85 };
  {
    using _timers = fakeTimers();
    await commands.sendCdp("Input.dispatchKeyEvent", { ...chord, type: "rawKeyDown" });
    await windowFocused;
    // ChatView refocuses the composer two frames after window focus.
    await act(() => {
      rs.advanceTimersToNextFrame();
      rs.advanceTimersToNextFrame();
    });
    await commands.sendCdp("Input.dispatchKeyEvent", { ...chord, type: "keyUp" });
  }

  await expect.element(page.getByTestId("composer-editor")).toHaveText("Revenue");
  // regression: #67468
  await expect.element(page.getByPlaceholder("Add an optional comment...")).toBeVisible();
});

it("keeps an unused side chat with an unsent draft when closing its tab", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-draft", 1);
  const sideChat = { ...threadWithHistory("side-draft", 0), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  const pane = page.getByTestId("side-thread-pane");
  await pane.getByTestId("composer-editor").click();
  await insertText("unfinished notes");
  await rs.waitFor(() => expect(readComposerDraftPrompt(sideChatRef)).toBe("unfinished notes"));
  await page.getByRole("button", { name: `Close ${sideChat.title}`, exact: true }).click();
  await expect.element(pane).not.toBeAttached();
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.delete");
  await pressKeys("{ControlOrMeta>}{Shift>}t{/Shift}{/ControlOrMeta}");
  // regression: #69750
  await expect.element(pane.getByTestId("composer-editor")).toContainText("unfinished notes");

  await pane.getByTestId("composer-editor").click();
  await pressKeys("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await rs.waitFor(() => expect(readComposerDraftPrompt(sideChatRef)).toBe(""));
  await page.getByRole("button", { name: `Close ${sideChat.title}`, exact: true }).click();
  await rs.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.delete"),
  );
});

it("attaches a desktop SnapShot to the chat in use, beside or over the main one", async () => {
  await page.viewport(1400, 900);
  using _settings = {
    [Symbol.dispose]: __resetClientSettingsPersistenceForTests,
  };
  const parent = threadWithHistory("parent-snapshot", 1);
  const sideChat = {
    ...threadWithHistory("side-snapshot", 0),
    sideChatOf: parent.id,
  };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], {
    acceptCommands: true,
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();

  let pending: DesktopSnapShot[] = [];
  let reading: Promise<void> | undefined;
  let receive: ((event: DesktopSnapShotEvent) => void) | undefined;
  const acknowledgeSnapShot = rs.fn(async (_id: string) => {
    pending = [];
  });
  using _bridge = stubGlobal("desktopBridge", {
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    getWindowZoomFactor: () => 1,
    onMenuAction: () => () => {},
    onWindowFullscreenStateChange: () => () => {},
    onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
      receive = listener;
      return () => {};
    },
    listPendingSnapShots: async () => pending,
    readSnapShot: async () => {
      await reading;
      return pending[0];
    },
    acknowledgeSnapShot,
    dismissSnapShotAnimation: async () => undefined,
  });
  await act(() =>
    updateClientSettings({
      snapShotEnabled: true,
      snapShotAnimations: false,
      snapShotPlaySound: false,
    }),
  );
  await rs.waitFor(() => expect(receive).toBeDefined());
  const startSnapShot = async (name: string, id: string) => {
    await act(async () => receive?.({ type: "requested", id }));
    pending = [
      {
        id: id as DesktopSnapShotId,
        name,
        dataUrl:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
        mimeType: "image/png",
        sizeBytes: 68,
        source: {
          kind: "snap-shot",
          capturedAt: "2026-09-01T00:00:00.000Z",
          appName: "Editor",
          windowTitle: name,
        },
      },
    ];
    await act(async () => receive?.({ type: "ready", id }));
  };
  const takeSnapShot = async (name: string, id: string) => {
    await startSnapShot(name, id);
    await rs.waitFor(() => expect(acknowledgeSnapShot).toHaveBeenCalledWith(id));
  };
  const imageNames = (threadRef: typeof parentRef) =>
    useComposerDraftStore
      .getState()
      .getComposerDraft(threadRef)
      ?.images.map(({ name }) => name) ?? [];

  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  const mainEditor = page.getByTestId("composer-editor").first();

  // Closing the tab of an unused side chat deletes it, unless a SnapShot is on its way there.
  const read = Promise.withResolvers<void>();
  reading = read.promise;
  await sideEditor.click();
  await startSnapShot("closed.png", "12345678-1234-1234-1234-123456789ad0");
  await page.getByRole("button", { name: `Close ${sideChat.title}`, exact: true }).click();
  await expect.element(sideEditor).not.toBeAttached();
  read.resolve();
  await rs.waitFor(() => expect(acknowledgeSnapShot).toHaveBeenCalledOnce());
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.delete");
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));

  await sideEditor.click();
  await takeSnapShot("side.png", "12345678-1234-1234-1234-123456789ad1");
  await expect.element(sideEditor).toBeFocused();

  await mainEditor.click();
  await takeSnapShot("main.png", "12345678-1234-1234-1234-123456789ad2");
  await expect.element(mainEditor).toBeFocused();

  await page.getByRole("button", { name: "Maximize panel" }).click();
  await takeSnapShot("maximized.png", "12345678-1234-1234-1234-123456789ad3");
  await expect.element(sideEditor).toBeFocused();

  expect(imageNames(sideChatRef)).toEqual(["closed.png", "side.png", "maximized.png"]);
  expect(imageNames(parentRef)).toEqual(["main.png"]);
});

// regression: #71217 one slow answer kept a reachable machine disabled while the move card was open
it("the move card offers a machine that answers again once its picker is opened", async () => {
  const history = threadWithHistory("move-card", 1);
  const answer = history.items.at(-1)!;
  const thread = {
    ...history,
    items: [
      ...history.items,
      {
        id: TurnItemId.make("move-request"),
        threadId: answer.threadId,
        runId: answer.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed" as const,
        title: null,
        startedAt: answer.startedAt,
        completedAt: answer.completedAt,
        updatedAt: answer.updatedAt,
        type: "handoff_request" as const,
        environmentId: EnvironmentId.make("linked-environment"),
        handoffStatus: "pending" as const,
      },
    ],
  };
  let reason: string | null = "Not answering right now.";
  using _environment = installFakeEnvironment([thread], { peerLinks: true });
  using _links = answerRpc(WS_METHODS.peerLinksList, () => Effect.succeed({ links: [] }));
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () =>
    Effect.sync(() => ({
      options: [
        {
          environmentId: EnvironmentId.make("linked-environment"),
          label: "Desktop",
          projectId: null,
          reason,
        },
      ],
      scratch: true,
    })),
  );
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const picker = page.getByRole("combobox", { name: "Machine to continue on" });
  await expect.element(picker).toContainText("Choose a machine");
  const move = page.getByRole("button", { name: "Move", exact: true, includeHidden: true });
  await expect.element(move).toBeDisabled();

  reason = null;
  await picker.click();
  await expect.element(move).toBeEnabled();
});
