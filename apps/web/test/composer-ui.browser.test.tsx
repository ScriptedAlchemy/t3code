import { featureOperationCatalog } from "@t3tools/plugin-api/feature-release";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  EnvironmentId,
  ChatAttachmentId,
  AuthOrchestrationOperateScope,
  AuthStandardClientScopes,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderInstanceId,
  sessionGrantsScope,
  type AuthEnvironmentScope,
  type AttachmentCreateUploadUrlInput,
  type OrchestrationV2ThreadLaunchInput,
  type PreviewAnnotationPayload,
  type ThreadId,
  type PluginOperationInput,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  ComposerExtensionSurface,
  createUiCommandRuntime,
  createComposerController,
  UiCommandProvider,
  useComposerController,
  useUiCommand,
  type ComposerActionButtonProps,
  type ComposerActions,
  type ComposerSurfaceProps,
  type PluginPageScope,
  type UiCommandInvocation,
} from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Suspense, lazy, useLayoutEffect, type ComponentType } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { composerLayoutRelease } from "@t3tools/plugin-composer-layout/release";
import {
  contextCodecRelease,
  threadContextSearchRelease,
} from "@t3tools/plugin-thread-context/release";
import {
  draftActionRelease,
  draftPagesRelease,
  draftIntentPolicyRelease,
} from "@t3tools/plugin-draft-action/release";
import { AppRoot } from "~/AppRoot";
import { openCommandPalette } from "~/commandPaletteBus";
import "~/index.css";
// Transform the real composer before the test's timeout starts.
import "~/components/ChatView";
import { isCommandPaletteMounted } from "~/commandPaletteStore";
import { ComposerControl } from "~/components/chat/ComposerControl";
import { ComposerExtensionProvider } from "~/components/chat/ComposerExtensionSurface";
import { RightPanelSurfaceContent } from "~/components/chat/RightPanelSurfaceContent";
import { draftFanoutSelectionsAtom } from "~/components/chat/chatViewSend";
import {
  addPreparingComposerImages,
  joinPreparedImagesToDraft,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import {
  composerTargetKey,
  DraftId,
  queuedRunEditDraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "~/composerDraftStore";
import { initializeFederatedUiPlugins } from "~/federation/uiPlugins";
import { installUiComposition } from "~/federation/uiComposition";
import { HostViewSurface } from "~/components/plugins/HostViewSurface";
import { isMacPlatform } from "~/lib/utils";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { fileContextReference } from "~/lib/composerContextRecords";
import { formatInlineContextReference } from "~/lib/composerContextReferences";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, fakeTimers, render } from "./render";

it("queries the mounted palette's backend scope and opens two distinct result destinations", async () => {
  createTestFederationHost();
  const release = threadContextSearchRelease();
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  using _plugins = { [Symbol.dispose]: installed.dispose };
  const thread = threadWithHistory("lookup-owner", 1);
  using _environment = installFakeEnvironment([thread], {
    featurePlugins: [
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        available: true,
        generation: "lookup-live",
        ...featureOperationCatalog(release.operations),
      },
    ],
  });
  const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: thread.id };
  const received: PluginOperationInput[] = [];
  using _backend = answerRpc(WS_METHODS.pluginsInvoke, (request: PluginOperationInput) => {
    received.push(request);
    return Effect.succeed({
      requestId: request.requestId,
      value: { ...request.scope, projectTitle: "fact:one", threadTitle: "symbol:two" },
    });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const source = `/${ENVIRONMENT_ID}/${thread.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [source] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  for (const resultKey of ["fact:one", "symbol:two"]) {
    await expect.poll(isCommandPaletteMounted).toBe(true);
    openCommandPalette({ query: "lookup" });
    await page.getByText(`Lookup ${resultKey}`, { exact: true }).click();
    await expect.element(page.getByTestId("selected-lookup-result")).toHaveTextContent(resultKey);
    expect(router.state.location.search).toMatchObject({ ...scope, resultKey });
    await act(() => router.navigate({ to: source }));
  }
  expect(received).toHaveLength(2);
  expect(
    received.every(
      (request) =>
        request.scope.projectId === scope.projectId &&
        request.scope.threadId === scope.threadId &&
        request.scope.environmentId === scope.environmentId &&
        request.pluginId === release.pluginId,
    ),
  ).toBe(true);
});

vi.mock("../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("./fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

async function desktopViewport(): Promise<AsyncDisposable> {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 900);
  return {
    [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
  };
}

function requireAnnotationSend() {
  const send = vi.mocked(RightPanelSurfaceContent).mock.calls.at(-1)?.[0].onSendAnnotation;
  if (!send) throw new Error("The real preview must supply its annotation send callback.");
  return send;
}

async function openAnnotationPanel(threadId: ThreadId) {
  const ref = { environmentId: ENVIRONMENT_ID, threadId };
  await act(() => useRightPanelStore.getState().openBrowser(ref, null));
  await expect
    .element(page.getByRole("button", { name: "Add panel surface", exact: true }))
    .toBeVisible();
}

// Preserve the real component and read its render arguments. A factory awaiting importOriginal
// can deadlock this module's ChatView -> SideThreadPane -> ChatView import cycle.
vi.mock(import("~/components/chat/RightPanelSurfaceContent"), { spy: true });

function acceptAttachmentUploads(beforeLoad?: () => Promise<void>): Disposable {
  const mint = answerRpc(
    WS_METHODS.attachmentsCreateUploadUrl,
    (input: AttachmentCreateUploadUrlInput) =>
      Effect.succeed({
        attachmentId: `composer-ui-${input.name}`,
        relativeUrl: `/api/attachments/upload/${encodeURIComponent(input.name)}`,
        expiresAt: 0,
      }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/api/assets/attachment/verified.txt", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    const loaded = () => this.dispatchEvent(new ProgressEvent("load"));
    if (beforeLoad) void beforeLoad().then(loaded);
    else queueMicrotask(loaded);
  });
  return {
    [Symbol.dispose]() {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

function SuspenseActionButton(props: ComposerActionButtonProps) {
  return <ComposerControl {...props} />;
}

function ResolvedComposerFooter({ Original }: ComposerSurfaceProps) {
  const { snapshot } = useComposerController();
  return (
    <div data-testid="resolved-composer-footer">
      {snapshot.text}
      <Original />
    </div>
  );
}

it.each(["thread", "draft", "multiple models", "side chat"] as const)(
  "dispatches the public composer's selected model and interaction mode for %s",
  async (destination) => {
    await using _viewport = await desktopViewport();
    createTestFederationHost();
    const accepted = vi.fn<(result: boolean | void) => void>();
    const selectedModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    let retainedActions: ComposerActions | undefined;
    function ModeAndModelActions() {
      const { snapshot, actions } = useComposerController();
      useLayoutEffect(() => {
        retainedActions ??= actions;
      }, [actions]);
      return (
        <>
          <output data-testid="composer-mode-model-choice">
            {snapshot.interactionMode} / {snapshot.modelSelection?.model}
          </output>
          <button
            type="button"
            onClick={() =>
              accepted(
                actions.requestInteractionMode("plan", { expectedRevision: snapshot.revision }),
              )
            }
          >
            Use fixture plan mode
          </button>
          <button
            type="button"
            onClick={() =>
              accepted(
                actions.requestModelSelection(selectedModel, {
                  expectedRevision: snapshot.revision,
                }),
              )
            }
          >
            Select fixture model
          </button>
          <button
            type="button"
            onClick={() =>
              accepted(
                actions.requestModelSelection(
                  { instanceId: "codex", model: "unavailable-fixture-model" },
                  { expectedRevision: snapshot.revision },
                ),
              )
            }
          >
            Select unavailable fixture model
          </button>
        </>
      );
    }
    const release: UiPluginRelease = {
      ...draftActionRelease(),
      pluginId: "test/composer-mode-model",
      contributions: [{ localId: "choose", kind: "toolbar", order: 0 }],
    };
    const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
    registry.register(release, {
      uiPlugin: {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        target: "web",
        contributions: [{ localId: "choose", kind: "toolbar", Component: ModeAndModelActions }],
      },
    });
    using _composition = { [Symbol.dispose]: installUiComposition(registry) };
    const thread = threadWithHistory(`composer-mode-${destination.replaceAll(" ", "-")}`, 1);
    const usesExistingThread = destination === "thread" || destination === "side chat";
    const submitted = Promise.withResolvers<void>();
    const uploadStarted = Promise.withResolvers<void>();
    const finishUpload = Promise.withResolvers<void>();
    using _uploads =
      destination === "side chat"
        ? acceptAttachmentUploads(async () => {
            uploadStarted.resolve();
            await finishUpload.promise;
          })
        : null;
    const launches: OrchestrationV2ThreadLaunchInput[] = [];
    let sessionScopes: ReadonlyArray<AuthEnvironmentScope> = AuthStandardClientScopes;
    using _environment = installFakeEnvironment(usesExistingThread ? [thread] : [], {
      acceptCommands: true,
      capabilities: { requiredWorktreeBootstrap: true },
      sessionScopes: () => sessionScopes,
      holdCommand: (command) => {
        if (command.type === "message.dispatch") submitted.resolve();
        return false;
      },
    });
    using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
      Effect.succeed({ commands: [] }),
    );
    using _launches = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      (input: OrchestrationV2ThreadLaunchInput) =>
        Effect.suspend(() => {
          launches.push(input);
          if (launches.length === (destination === "multiple models" ? 2 : 1)) submitted.resolve();
          return Effect.never;
        }),
    );
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(thread.id);
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    const target = usesExistingThread ? threadRef : draftId;
    if (!usesExistingThread) {
      store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: thread.id,
        branch: "main",
        envMode: "local",
        environmentSelection: "manual",
        workspaceExplicit: true,
        runtimeMode: "full-access",
      });
    }
    store.setModelSelection(target, { instanceId: selectedModel.instanceId, model: "gpt-5.4" });
    const prompt = "Use the selected planning model";
    store.setPrompt(target, destination === "side chat" ? `/side ${prompt}` : prompt);
    if (destination === "side chat") {
      const data =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      const file = new File(
        [Uint8Array.from(atob(data), (character) => character.charCodeAt(0))],
        "side-chat.png",
        { type: "image/png" },
      );
      store.addImages(target, [
        {
          type: "image",
          id: "side-chat-upload",
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          file,
          previewUrl: `data:image/png;base64,${data}`,
        },
      ]);
    }
    const fanout = draftFanoutSelectionsAtom(scopedThreadKey(threadRef));
    using _draft = {
      [Symbol.dispose]() {
        store.clearDraftThread(target);
        appAtomRegistry.set(fanout, null);
      },
    };
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [
          usesExistingThread ? `/${ENVIRONMENT_ID}/${thread.id}` : `/draft/${draftId}`,
        ],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    using _pendingUpload = { [Symbol.dispose]: () => finishUpload.resolve() };
    await page.getByRole("button", { name: "Use fixture plan mode", exact: true }).click();
    await expect
      .element(page.getByTestId("composer-mode-model-choice"))
      .toHaveTextContent("plan / gpt-5.4");
    await page.getByRole("button", { name: "Select fixture model", exact: true }).click();
    await expect
      .element(page.getByTestId("composer-mode-model-choice"))
      .toHaveTextContent("plan / gpt-5.5");
    await page
      .getByRole("button", { name: "Select unavailable fixture model", exact: true })
      .click();
    expect(accepted.mock.calls).toEqual([[true], [true], [false]]);
    await expect
      .element(page.getByTestId("composer-mode-model-choice"))
      .toHaveTextContent("plan / gpt-5.5");
    if (destination === "thread") {
      const refreshSession = async (canOperate: boolean) => {
        const checked = Promise.withResolvers<void>();
        const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
        using _subscription = {
          [Symbol.dispose]: appAtomRegistry.subscribe(session, (result) => {
            if (
              result._tag === "Success" &&
              !result.waiting &&
              sessionGrantsScope(result.value, AuthOrchestrationOperateScope) === canOperate
            )
              checked.resolve();
          }),
        };
        await act(() => appAtomRegistry.refresh(session));
        await checked.promise;
      };
      sessionScopes = AuthStandardClientScopes.filter(
        (scope) => scope !== AuthOrchestrationOperateScope,
      );
      await refreshSession(false);
      if (!retainedActions) throw new Error("The real composer must publish its public actions.");
      expect(retainedActions.requestInteractionMode("default")).toBe(false);
      expect(retainedActions.requestModelSelection({ instanceId: "codex", model: "gpt-5.4" })).toBe(
        false,
      );
      expect(store.getComposerDraft(target)?.interactionMode).toBe("plan");
      expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual(
        [],
      );
      sessionScopes = AuthStandardClientScopes;
      await refreshSession(true);
    }
    if (destination === "multiple models") {
      await act(() =>
        appAtomRegistry.set(fanout, [
          selectedModel,
          { instanceId: selectedModel.instanceId, model: "gpt-5.4" },
        ]),
      );
    }
    await page.getByRole("button", { name: "Submit message", exact: true }).click();
    if (destination === "side chat") {
      await uploadStarted.promise;
      await expect.element(page.getByTestId("composer-editor")).toMatchTextContent(/^$/);
      const actions = retainedActions;
      if (!actions) throw new Error("The real composer must publish its public actions.");
      await act(() =>
        expect(actions.requestModelSelection({ instanceId: "codex", model: "gpt-5.4" })).toBe(true),
      );
      await expect
        .element(page.getByTestId("composer-mode-model-choice"))
        .toHaveTextContent("plan / gpt-5.4");
      finishUpload.resolve();
    }
    await submitted.promise;
    if (usesExistingThread) {
      const commands = dispatchedCommands();
      const fork = commands.find((command) => command.type === "thread.fork");
      const targetThreadId = destination === "side chat" ? fork?.targetThreadId : thread.id;
      if (destination === "side chat") {
        expect(fork).toMatchObject({ sourceThreadId: thread.id, sideChat: true });
        expect(targetThreadId).toBeDefined();
      }
      const modeIndex = commands.findIndex(
        (command) => command.type === "thread.interaction-mode.set",
      );
      const messageIndex = commands.findIndex((command) => command.type === "message.dispatch");
      expect(commands[modeIndex]).toMatchObject({
        threadId: targetThreadId,
        interactionMode: "plan",
      });
      expect(messageIndex).toBeGreaterThan(modeIndex);
      expect(commands[messageIndex]).toMatchObject({
        threadId: targetThreadId,
        text: prompt,
        modelSelection: selectedModel,
      });
    } else {
      expect(launches).toHaveLength(destination === "multiple models" ? 2 : 1);
      for (const launch of launches) {
        expect(launch).toMatchObject({
          projectId: PROJECT_ID,
          runtimeMode: "full-access",
          interactionMode: "plan",
          initialMessage: { text: "Use the selected planning model", attachments: [] },
          workspaceStrategy:
            destination === "multiple models"
              ? { type: "worktree", baseRef: "main" }
              : { type: "root", branch: "main" },
        });
      }
      expect(launches.map((launch) => launch.modelSelection.model).toSorted()).toEqual(
        destination === "multiple models" ? ["gpt-5.4", "gpt-5.5"] : ["gpt-5.5"],
      );
      expect(new Set(launches.map((launch) => launch.threadId)).size).toBe(launches.length);
    }
  },
);

function CancelDuringCommit({
  revision,
  record,
}: {
  readonly revision: number;
  readonly record: (result: boolean | void) => void;
}) {
  const { actions } = useComposerController();
  // Exercise a remote effect racing the host's committed controller publication.
  useLayoutEffect(() => {
    record(actions.requestCancel({ expectedRevision: Math.max(0, revision - 1) }));
  }, [actions, revision, record]);
  return null;
}

it("rejects a previous run's action during the next host commit", async () => {
  using _environment = installFakeEnvironment([], { acceptCommands: true });
  const cancel = vi.fn(() => true);
  const record = vi.fn<(result: boolean | void) => void>();
  const snapshot = {
    environmentId: ENVIRONMENT_ID,
    projectId: null,
    threadId: null,
    draftKey: "commit-order-draft",
    revision: 0,
    text: "",
    attachmentCount: 0,
    canEdit: true,
    canSubmit: false,
    disabledReason: null,
    isRunning: true,
    canCancel: true,
    runId: "run-a",
  };
  const view = (revision: number) => (
    <ComposerExtensionProvider
      snapshot={{ ...snapshot, revision, runId: revision === 0 ? "run-a" : "run-b" }}
      onEdit={() => true}
      onSubmit={() => true}
      onCancel={cancel}
    >
      <CancelDuringCommit revision={revision} record={record} />
    </ComposerExtensionProvider>
  );
  await using screen = await render(view(0), { router: false });
  expect(cancel).toHaveBeenCalledTimes(1);
  await screen.rerender(view(1));
  expect(record.mock.calls).toEqual([[true], [false]]);
  expect(cancel).toHaveBeenCalledTimes(1);
});

function ScopedCommandAction() {
  const command = useUiCommand("test/view-commands/run");
  return (
    <button disabled={!command.available || command.running} onClick={() => void command.execute()}>
      Scoped view action
    </button>
  );
}

function ScopedCommandView({ scope }: { readonly scope: PluginPageScope }) {
  return (
    <HostViewSurface
      surface="timeline.actions"
      scope={scope}
      data={{
        messageId: "scoped-message",
        role: "assistant",
        text: "Scoped response",
        streaming: false,
      }}
    >
      <span>Host message actions</span>
    </HostViewSurface>
  );
}

it("binds a view command to its scope without registering another global shortcut", async () => {
  const started = Promise.withResolvers<UiCommandInvocation>();
  const finish = Promise.withResolvers<void>();
  const run = vi.fn(async (invocation: UiCommandInvocation) => {
    started.resolve(invocation);
    await finish.promise;
  });
  const release: UiPluginRelease = {
    format: 1,
    pluginId: "test/view-commands",
    releaseId: "v1",
    hostApiVersion: "1",
    reactVersion: draftActionRelease().reactVersion,
    artifacts: { web: { entry: "/view-commands/mf-manifest.json", expose: "./ui" } },
    contributions: [
      {
        localId: "run",
        kind: "command",
        order: 0,
        title: "Scoped action",
        scope: "environment",
        shortcut: { code: "KeyI", shift: true, alt: true },
      },
      { localId: "action", kind: "view.contribution", surface: "timeline.actions", order: 0 },
    ],
  };
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  registry.register(release, {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [
        { localId: "run", kind: "command", execute: run },
        {
          localId: "action",
          kind: "view.contribution",
          surface: "timeline.actions",
          Component: ScopedCommandAction,
        },
      ],
    },
  });
  using _composition = { [Symbol.dispose]: installUiComposition(registry) };
  const environmentId = EnvironmentId.make("view-environment-a");
  await using screen = await render(<ScopedCommandView scope={{ environmentId }} />, {
    router: false,
  });
  const button = screen.getByRole("button", { name: "Scoped view action" });
  await act(() =>
    button.element().dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyI",
        key: "I",
        ctrlKey: !isMacPlatform(navigator.platform),
        metaKey: isMacPlatform(navigator.platform),
        shiftKey: true,
        altKey: true,
        bubbles: true,
      }),
    ),
  );
  expect(run).not.toHaveBeenCalled();
  await button.click();
  const invocation = await started.promise;
  expect(invocation.scope.environmentId).toBe(environmentId);
  await screen.rerender(
    <ScopedCommandView scope={{ environmentId: EnvironmentId.make("view-environment-b") }} />,
  );
  expect(invocation.signal.aborted).toBe(true);
  finish.resolve();
});

it("contains a suspended contribution and resumes it against the retained composer controller", async () => {
  const pending = Promise.withResolvers<{ default: ComponentType<ComposerSurfaceProps> }>();
  const LazyFooter = lazy(() => pending.promise);
  const Footer = (props: ComposerSurfaceProps) => <LazyFooter {...props} />;
  const release: UiPluginRelease = {
    ...composerLayoutRelease(),
    contributions: [
      { localId: "pending", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
    ],
  };
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release }],
    selectedReplacement: `${release.pluginId}/pending`,
  });
  registry.register(release, {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [{ localId: "pending", kind: "replacement", Component: Footer }],
    },
  });
  const owner = createComposerController(
    {
      environmentId: "suspense-environment",
      projectId: "project-a",
      threadId: "suspense-thread",
      draftKey: "suspense-draft",
      revision: 0,
      text: "Retained draft",
      attachmentCount: 1,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
    },
    { appendText: () => false, replaceText: () => false, requestSubmit: () => false },
  );
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      registry.dispose();
    },
  };
  await using screen = await render(
    <Suspense fallback={<div data-testid="outer-loading">Loading application</div>}>
      <ComposerControl onClick={() => {}}>Host Send</ComposerControl>
      <ComposerExtensionSurface
        registry={registry}
        controller={owner.controller}
        ActionButton={SuspenseActionButton}
      >
        <span data-testid="retained-host-controls">Host controls</span>
      </ComposerExtensionSurface>
    </Suspense>,
    // The public composition boundary needs no router or application connection.
    { router: false },
  );
  await expect.element(screen.getByRole("button", { name: "Host Send" })).toBeVisible();
  await expect.element(screen.getByTestId("retained-host-controls")).toBeVisible();
  await expect.element(screen.getByTestId("outer-loading")).not.toBeInTheDocument();
  await act(() =>
    owner.publish({ ...owner.controller.getSnapshot(), text: "Edited while waiting", revision: 1 }),
  );
  await act(() => pending.resolve({ default: ResolvedComposerFooter }));
  await expect
    .element(screen.getByTestId("resolved-composer-footer"))
    .toMatchTextContent(/^Edited while waiting/);
  await expect.element(screen.getByTestId("retained-host-controls")).toBeVisible();
});

it("revokes removed composer contributions without revoking the host or active siblings", async () => {
  const contribution = { localId: "action", kind: "toolbar", order: 0 } as const;
  const command = {
    localId: "late",
    kind: "command",
    title: "Late",
    scope: "composer",
    order: 0,
  } as const;
  const release: UiPluginRelease = {
    ...composerLayoutRelease(),
    contributions: [contribution, command],
  };
  const sibling: UiPluginRelease = {
    ...release,
    pluginId: "example/composer-sibling",
    contributions: [contribution],
  };
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [
      { enabled: true, release },
      { enabled: true, release: sibling },
    ],
  });
  const submit = vi.fn(() => true);
  const edit = vi.fn((_text: string) => true);
  const owner = createComposerController(
    {
      environmentId: "lease-environment",
      projectId: null,
      threadId: null,
      draftKey: "lease-draft",
      revision: 0,
      text: "",
      attachmentCount: 0,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
    },
    { appendText: edit, replaceText: edit, requestSubmit: submit },
  );
  const context = {
    scope: { environmentId: EnvironmentId.make("lease-environment") },
    composer: owner.controller,
  };
  const runtime = createUiCommandRuntime(registry, {
    getSnapshot: () => context,
    subscribe: () => () => {},
  });
  using _resources = {
    [Symbol.dispose]: () => {
      runtime.dispose();
      owner.dispose();
      registry.dispose();
    },
  };
  const captured = new Map<string, ComposerActions>();
  const capture = (name: string) =>
    function Probe() {
      const { actions } = useComposerController();
      return (
        <button type="button" onClick={() => captured.set(name, actions)}>
          {name}
        </button>
      );
    };
  const started = Promise.withResolvers<UiCommandInvocation>();
  const finish = Promise.withResolvers<void>();
  const onCommand = async (invocation: UiCommandInvocation) => {
    started.resolve(invocation);
    await finish.promise;
  };
  const fromCleanup = vi.fn(() => captured.get("Primary")?.appendText("during unload"));
  const Primary = capture("Primary");
  function CommandProbe() {
    const command = useUiCommand(`${release.pluginId}/late`);
    return (
      <button
        type="button"
        onClick={() => {
          void command.execute();
        }}
      >
        Start command
      </button>
    );
  }
  function Contribution() {
    return (
      <>
        <Primary />
        <CommandProbe />
      </>
    );
  }
  const primary = {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      activate: (onCleanup: (cleanup: () => void) => void) => onCleanup(fromCleanup),
      contributions: [
        { kind: "toolbar", localId: "action", Component: Contribution },
        { kind: "command", localId: "late", execute: onCommand },
      ],
    },
  };
  const unregister = registry.register(release, primary);
  registry.register(sibling, {
    uiPlugin: {
      pluginId: sibling.pluginId,
      releaseId: sibling.releaseId,
      hostApiVersion: sibling.hostApiVersion,
      target: "web",
      contributions: [{ kind: "toolbar", localId: "action", Component: capture("Sibling") }],
    },
  });
  const view = (show: boolean) => (
    <UiCommandProvider runtime={runtime}>
      {show ? (
        <ComposerExtensionSurface
          registry={registry}
          controller={owner.controller}
          ActionButton={SuspenseActionButton}
        >
          <button type="button" onClick={() => owner.controller.actions.requestSubmit()}>
            Send
          </button>
        </ComposerExtensionSurface>
      ) : null}
    </UiCommandProvider>
  );
  // The public composition boundary needs no router or application connection.
  await using screen = await render(view(true), { router: false });
  await screen.getByRole("button", { name: "Primary" }).click();
  await screen.getByRole("button", { name: "Sibling" }).click();
  const first = captured.get("Primary")!;
  const activeSibling = captured.get("Sibling")!;
  await act(() => {
    unregister();
    registry.register(release, primary);
  });
  expect(fromCleanup).toHaveReturnedWith(false);
  expect(first.requestSubmit()).toBe(false);
  expect(activeSibling.appendText("still mounted")).toBe(true);
  await screen.getByRole("button", { name: "Primary" }).click();
  const next = captured.get("Primary")!;
  expect(next.appendText("new registration")).toBe(true);
  await screen.getByRole("button", { name: "Send" }).click();
  expect(submit).toHaveBeenCalledTimes(1);
  await screen.getByRole("button", { name: "Start command" }).click();
  const invocation = await started.promise;
  await screen.rerender(view(false));
  expect(invocation.signal.aborted).toBe(true);
  expect(invocation.actions?.requestSubmit()).toBe(false);
  expect(next.appendText("after unmount")).toBe(false);
  finish.resolve();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(edit.mock.calls.map(([text]) => text)).toEqual(["still mounted", "new registration"]);
});

it("composes the complete host parts with one draft owner and restores them after unload", async () => {
  await using _viewport = await desktopViewport();
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    selectedEditor: "t3/composer-layout/plain-editor",
    selectedLayout: "t3/composer-layout/complete",
    plugins: [{ enabled: true, release: composerLayoutRelease() }],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("composer-editor-replacement", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot owns the real router.
    router: false,
  });
  const editor = page.getByTestId("federated-plain-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByTestId("composer-editor")).not.toBeInTheDocument();
  await editor.fill("Keep this draft");
  await expect.element(editor).toHaveValue("Keep this draft");
  await expect
    .element(page.getByTestId("federated-complete-composer"))
    .toMatchTextContent(/15 characters/);
  await expect
    .element(page.getByRole("button", { name: "Submit message", exact: true }))
    .toBeVisible();
  await page.screenshot({ path: "__screenshots__/composer-complete-layout.png", fullPage: false });
  await act(() => installed.dispose());
  await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("Keep this draft");
  await expect.element(editor).not.toBeInTheDocument();
  await expect.element(page.getByTestId("federated-complete-composer")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Submit message", exact: true }))
    .toBeVisible();
  await page.screenshot({ path: "__screenshots__/composer-native-fallback.png", fullPage: false });
});

it("dispatches only the files left attached by the emitted replacement editor", async () => {
  await using _viewport = await desktopViewport();
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    selectedEditor: "t3/composer-layout/plain-editor",
    plugins: [{ enabled: true, release: composerLayoutRelease() }],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("composer-editor-file-replacement", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    capabilities: { attachmentUploads: true },
  });
  using _uploads = acceptAttachmentUploads();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const target = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const makeFile = (id: string): ComposerFileAttachment => ({
    type: "file",
    id,
    name: `${id}.txt`,
    mimeType: "text/plain",
    sizeBytes: 3,
    file: new File(["abc"], `${id}.txt`, { type: "text/plain" }),
  });
  const removed = makeFile("removed");
  const retained = makeFile("retained");
  const standalone = makeFile("standalone");
  const removedReference = formatInlineContextReference(fileContextReference(removed));
  const retainedReference = formatInlineContextReference(fileContextReference(retained));
  const store = useComposerDraftStore.getState();
  store.addFiles(target, [removed, retained, standalone]);
  store.setPrompt(target, `Read ${removedReference} ${retainedReference} ${retainedReference}`);
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot owns the real router.
    router: false,
  });
  const editor = page.getByTestId("federated-plain-editor");
  const editedText = `Read ${retainedReference}`;
  await editor.fill(editedText);
  await expect.element(editor).toHaveValue(editedText);
  expect(store.getComposerDraft(target)?.files.map((file) => file.id)).toEqual([
    retained.id,
    standalone.id,
  ]);
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() => {
    const dispatch = dispatchedCommands().find((command) => command.type === "message.dispatch");
    expect(dispatch).toMatchObject({ text: editedText });
    if (dispatch?.type !== "message.dispatch") throw new Error("Expected message dispatch");
    expect(dispatch.attachments.map((attachment) => attachment.name)).toEqual([
      retained.name,
      standalone.name,
    ]);
    expect(dispatch.context?.records).toEqual([
      expect.objectContaining({
        kind: "file",
        contextId: fileContextReference(retained).contextId,
      }),
      expect.objectContaining({
        kind: "file",
        contextId: fileContextReference(standalone).contextId,
      }),
    ]);
    const projected = projectComposerContextForProvider({
      text: dispatch.text,
      records: dispatch.context?.records ?? [],
    });
    expect(projected).toContain("retained.txt");
    expect(projected).not.toMatch(/removed\.txt|standalone\.txt|unavailable="true"/);
  });
});

it.each(["omit", "duplicate", "crash"])(
  "falls back without losing the draft when the emitted full layout requests %s",
  async (failure) => {
    await using _viewport = await desktopViewport();
    createTestFederationHost();
    const installed = await initializeFederatedUiPlugins({
      format: 1,
      selectedEditor: "t3/composer-layout/plain-editor",
      selectedLayout: "t3/composer-layout/complete",
      plugins: [{ enabled: true, release: composerLayoutRelease() }],
    });
    using _plugins = { [Symbol.dispose]: () => installed.dispose() };
    const thread = threadWithHistory(`composer-layout-${failure}`, 1);
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot owns the real router.
      router: false,
    });
    await expect.element(page.getByTestId("federated-complete-composer")).toBeVisible();
    const text = `Preserve this draft [fixture-layout-${failure}]`;
    await page.getByTestId("federated-plain-editor").fill(text);
    await expect.element(page.getByTestId("federated-complete-composer")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("federated-plain-editor")).toHaveValue(text);
    await expect
      .element(page.getByRole("button", { name: "Submit message", exact: true }))
      .toBeVisible();
    expect(
      dispatchedCommands().filter((command) => command.type === "message.dispatch"),
    ).toHaveLength(0);
  },
);

it("composes independent UI artifacts around the real composer without replacing its draft or send owner", async () => {
  await using _viewport = await desktopViewport();
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    selectedLayout: "t3/composer-layout/complete",
    selectedReplacement: "t3/composer-layout/compact",
    plugins: [
      { enabled: true, release: composerLayoutRelease() },
      { enabled: true, release: draftActionRelease() },
      { enabled: true, release: draftIntentPolicyRelease() },
    ],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("composer-federation", 1);
  let holdPreparedMessage = true;
  const firstDispatch = Promise.withResolvers<void>();
  const retryDispatch = Promise.withResolvers<void>();
  let messageDispatchCount = 0;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => {
      if (command.type !== "message.dispatch") return false;
      messageDispatchCount++;
      (messageDispatchCount === 1 ? firstDispatch : retryDispatch).resolve();
      return holdPreparedMessage;
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot owns the real router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  const layout = page.getByTestId("federated-composer-layout");
  await expect.element(page.getByTestId("federated-complete-composer")).toBeVisible();
  await expect.element(layout).toBeVisible();
  await expect.element(page.getByTestId("federated-composer-compact")).toBeVisible();
  expect(
    getComputedStyle(layout.element()).getPropertyValue("--t3-composer-layout-loaded").trim(),
  ).toBe("1");
  await userEvent.click(editor);
  {
    // The user can select the inserted text before its deferred focus runs.
    using _timers = fakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    await userEvent.keyboard("{ControlOrMeta>}{Shift>}{Alt>}[KeyI]{/Alt}{/Shift}{/ControlOrMeta}");
    await expect.element(editor).toHaveTextContent("Federated draft action");
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    expect(window.getSelection()?.toString()).toBe("Federated draft action");
    await act(() => vi.runOnlyPendingTimers());
    await userEvent.keyboard("{Backspace}");
    await page.screenshot({
      path: "__screenshots__/composer-selection-preserved.png",
      fullPage: false,
    });
    await expect.element(editor).toHaveTextContent("");
  }
  openCommandPalette({ query: "Insert fixture draft" });
  {
    const palette = page.getByTestId("command-palette");
    await expect.element(palette).toBeVisible();
    // Keep the actual close lifecycle pending until the user has selected the inserted text.
    const closeBarrier = palette.element().animate([{ opacity: 1 }, { opacity: 1 }], {
      duration: 1,
    });
    closeBarrier.pause();
    using _closeBarrier = { [Symbol.dispose]: () => closeBarrier.cancel() };
    await page.getByRole("option", { name: "Insert fixture draft", exact: true }).click();
    await expect.element(editor).toHaveTextContent("Federated draft action");
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.element()));
    await userEvent.click(editor);
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    expect(window.getSelection()?.toString()).toBe("Federated draft action");
    await act(() => closeBarrier.finish());
    await expect.element(palette).not.toBeInTheDocument();
    await page.screenshot({
      path: "__screenshots__/composer-palette-selection-preserved.png",
      fullPage: false,
    });
    expect(window.getSelection()?.toString()).toBe("Federated draft action");
    await userEvent.keyboard("{Backspace}");
    await expect.element(editor).toHaveTextContent("");
  }
  await page.getByRole("button", { name: "Insert fixture draft", exact: true }).click();
  await expect.element(editor).toHaveTextContent("Federated draft action");
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.element()));
  await expect
    .element(page.getByTestId("federated-composer-summary"))
    .toHaveTextContent("22 characters · 0 attachments");

  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " [fixture-block]" });
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  const validation = page.getByText("Remove [fixture-block] before sending this fixture draft.", {
    exact: true,
  });
  await expect.element(validation).toBeVisible();
  const messages = () =>
    dispatchedCommands().filter((command) => command.type === "message.dispatch");
  expect(messages()).toHaveLength(0);
  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " keyboard" });
  await expect.element(editor).toHaveTextContent("Federated draft action [fixture-block] keyboard");
  await expect.element(validation).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await expect.element(validation).toBeVisible();
  expect(messages()).toHaveLength(0);
  await expect.element(editor).toMatchTextContent(/\[fixture-block\]/);

  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await cdp().send("Input.insertText", { text: "Retained draft" });
  await expect.element(editor).toHaveTextContent("Retained draft");
  using _uploads = acceptAttachmentUploads();
  const bytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    ),
    (char) => char.charCodeAt(0),
  );
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([bytes], "retained.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "retained.png" })).toBeVisible();
  await expect
    .element(page.getByTestId("federated-composer-summary"))
    .toMatchTextContent(/^\d+ characters · 1 attachments$/);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " [fixture-crash] [fixture-block]" });
  await expect.element(layout).not.toBeInTheDocument();
  await expect
    .element(editor)
    .toMatchTextContent(/Retained draft[\s\S]*\[fixture-crash\] \[fixture-block\]/);
  await expect.element(page.getByRole("img", { name: "retained.png" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Insert fixture draft", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await expect.element(validation).toBeVisible();
  expect(messages()).toHaveLength(0);

  // Focus the editor itself; clicking its center can open the inline image preview.
  await act(() => editor.element().focus());
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await cdp().send("Input.insertText", { text: "[fixture-prepare-block]" });
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await expect.element(validation).toBeVisible();
  expect(messages()).toHaveLength(0);
  await act(() => editor.element().focus());
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await cdp().send("Input.insertText", { text: "[fixture-prepare] Approved federated draft" });
  await page.getByRole("button", { name: "Remove retained.png", exact: true }).click();
  await expect.element(page.getByRole("img", { name: "retained.png" })).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("[fixture-prepare] Approved federated draft");
  await expect.element(validation).not.toBeInTheDocument();
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await firstDispatch.promise;
  expect(messages()).toHaveLength(1);
  expect(messages()[0]).toMatchObject({
    text: "Prepared: Approved federated draft",
    attachments: [],
  });
  await act(() => rejectPendingCommand("Fixture send rejected"));
  await expect.element(editor).toHaveTextContent("[fixture-prepare] Approved federated draft");
  expect(messages()).toHaveLength(1);
  holdPreparedMessage = false;
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await retryDispatch.promise;
  expect(messages()).toHaveLength(2);
  expect(messages()[1]).toMatchObject({
    text: "Prepared: Approved federated draft",
    attachments: [],
  });
});

it("waits for a held image before preparing the real composer intent and retains rejected content", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 900);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    plugins: [
      { enabled: true, release: draftActionRelease() },
      { enabled: true, release: draftIntentPolicyRelease() },
    ],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("composer-held-intent", 1);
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
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "[fixture-prepare-block]" });
  const target = { environmentId: ENVIRONMENT_ID, threadId: thread.id };
  const key = composerTargetKey(target);
  const id = "held-intent-image";
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const file = new File([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], "held.png", {
    type: "image/png",
  });
  using _preparing = {
    [Symbol.dispose]: () =>
      removePreparingComposerImages(key, new Set([id]), { cancelSubmission: true }),
  };
  await act(() => addPreparingComposerImages(key, [{ id, name: file.name, file, hidden: false }]));
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await expect
    .element(page.getByText("Sending once image is ready", { exact: true }))
    .toBeVisible();
  const rejection = page.getByText("Remove [fixture-block] before sending this fixture draft.", {
    exact: true,
  });
  await expect.element(rejection).not.toBeInTheDocument();
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);

  await act(() => {
    joinPreparedImagesToDraft(() =>
      useComposerDraftStore.getState().addImages(target, [
        {
          type: "image",
          id,
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          file,
          previewUrl: `data:image/png;base64,${data}`,
        },
      ]),
    );
    removePreparingComposerImages(key, new Set([id]));
  });
  await expect.element(rejection).toBeVisible();
  await expect.element(editor).toHaveTextContent("[fixture-prepare-block]");
  await expect.element(page.getByRole("img", { name: "held.png", exact: true })).toBeVisible();
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.images).toHaveLength(1);
});

it.each([false, true])(
  "prepares a same-tick annotation send and retains it after validation rejects (screenshot: %s)",
  async (withScreenshot) => {
    const previousViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
    };
    vi.mocked(RightPanelSurfaceContent).mockClear();
    createTestFederationHost();
    const installed = await initializeFederatedUiPlugins({
      format: 1,
      plugins: [
        { enabled: true, release: draftActionRelease() },
        { enabled: true, release: draftIntentPolicyRelease() },
      ],
    });
    using _plugins = { [Symbol.dispose]: () => installed.dispose() };
    const thread = threadWithHistory(`composer-annotation-intent-${withScreenshot}`, 1);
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
    await userEvent.click(editor);
    await cdp().send("Input.insertText", { text: "Keep the user's draft" });
    await expect.element(editor).toHaveTextContent("Keep the user's draft");
    const data =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const file = new File([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], "crop.png", {
      type: "image/png",
    });
    const annotation: PreviewAnnotationPayload = {
      id: `annotation-intent-${withScreenshot}`,
      pageUrl: "http://localhost:5173/",
      pageTitle: "Preview",
      comment: "[fixture-annotation-prepare-block]",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: withScreenshot
        ? {
            dataUrl: `data:image/png;base64,${data}`,
            width: 1,
            height: 1,
            cropRect: { x: 0, y: 0, width: 1, height: 1 },
          }
        : null,
      createdAt: "2026-10-16T00:00:00.000Z",
    };
    const image: ComposerImageAttachment | null = withScreenshot
      ? {
          type: "image",
          id: annotation.id,
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          file,
          previewUrl: `data:image/png;base64,${data}`,
        }
      : null;
    const target = { environmentId: ENVIRONMENT_ID, threadId: thread.id };
    await openAnnotationPanel(thread.id);
    const send = requireAnnotationSend();
    await act(() => {
      // This is the bridge's ordering: write first, then send before a composer render.
      useComposerDraftStore.getState().addPreviewAnnotation(target, annotation);
      if (image) useComposerDraftStore.getState().addImages(target, [image]);
      send(annotation, image);
    });

    await expect
      .element(
        page.getByText("Remove [fixture-block] before sending this fixture draft.", {
          exact: true,
        }),
      )
      .toBeVisible();
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual(
      [],
    );
    const draft = useComposerDraftStore.getState().getComposerDraft(target);
    expect(draft?.prompt).toContain("Keep the user's draft");
    expect(draft?.previewAnnotations.map((record) => record.id)).toEqual([annotation.id]);
    expect(draft?.images).toHaveLength(withScreenshot ? 1 : 0);
    await expect.element(editor).toMatchTextContent(/Keep the user's draft/);
    await expect.element(editor).toMatchTextContent(/fixture-annotation-prepare-block/);
  },
);

it.each(["ordinary", "deferred", "annotation"] as const)(
  "counts retained queued-message attachments during %s intent admission",
  async (mode) => {
    const previousViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
    };
    createTestFederationHost();
    const installed = await initializeFederatedUiPlugins({
      format: 1,
      plugins: [
        { enabled: true, release: draftActionRelease() },
        { enabled: true, release: draftIntentPolicyRelease() },
      ],
    });
    using _plugins = { [Symbol.dispose]: () => installed.dispose() };
    const history = threadWithHistory(`composer-retained-count-${mode}`, 2);
    const queued = history.runs[1]!;
    const queuedText = "Queued draft with retained file";
    const retainedFile = {
      type: "file" as const,
      id: ChatAttachmentId.make("retained-queued-file"),
      name: "retained.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
    };
    const thread = {
      ...history,
      runs: [
        { ...history.runs[0]!, status: "running" as const, completedAt: null },
        { ...queued, status: "queued" as const, startedAt: null, completedAt: null },
      ],
      messages: [
        {
          id: queued.userMessageId!,
          threadId: history.id,
          runId: queued.id,
          nodeId: null,
          role: "user" as const,
          text: queuedText,
          attachments: [retainedFile],
          streaming: false,
          createdAt: queued.requestedAt,
          updatedAt: queued.requestedAt,
          createdBy: "user" as const,
          creationSource: "web" as const,
        },
      ],
      items: history.items
        .filter((item) => item.runId !== queued.id || item.type === "user_message")
        .map((item) =>
          item.type === "user_message" && item.runId === queued.id
            ? {
                ...item,
                text: queuedText,
                attachments: [retainedFile],
              }
            : item,
        ),
    };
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
    await page.getByRole("button", { name: "Edit queued message", exact: true }).click();
    await expect.element(page.getByText("Editing in the composer", { exact: true })).toBeVisible();
    const target = queuedRunEditDraftId(
      { environmentId: ENVIRONMENT_ID, threadId: thread.id },
      queued.id,
    );
    const marker =
      mode === "deferred" ? "[fixture-two-attachments-block]" : "[fixture-one-attachment-block]";
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toMatchTextContent(/Queued draft with retained file/);
    await expect
      .element(page.getByRole("button", { name: "Remove retained.txt", exact: true }))
      .toBeVisible();
    await userEvent.click(editor);
    await userEvent.keyboard("{ControlOrMeta>}{End}{/ControlOrMeta}");
    await cdp().send("Input.insertText", { text: ` Retained queued draft ${marker}` });
    await expect.element(editor).toMatchTextContent(/Retained queued draft/);
    await expect
      .element(page.getByRole("button", { name: "Remove retained.txt", exact: true }))
      .toBeVisible();

    if (mode === "annotation") {
      const annotation: PreviewAnnotationPayload = {
        id: "queued-count-annotation",
        pageUrl: "http://localhost:5173/",
        pageTitle: "Preview",
        comment: "Keep this annotation",
        elements: [],
        regions: [],
        strokes: [],
        styleChanges: [],
        screenshot: null,
        createdAt: "2026-10-16T00:00:00.000Z",
      };
      await openAnnotationPanel(thread.id);
      const send = requireAnnotationSend();
      await act(() => {
        useComposerDraftStore.getState().addPreviewAnnotation(target, annotation);
        send(annotation, null);
      });
    } else if (mode === "deferred") {
      const id = "queued-count-preparing-image";
      const key = composerTargetKey(target);
      const data =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      const file = new File(
        [Uint8Array.from(atob(data), (char) => char.charCodeAt(0))],
        "new.png",
        {
          type: "image/png",
        },
      );
      using _preparing = {
        [Symbol.dispose]: () =>
          removePreparingComposerImages(key, new Set([id]), { cancelSubmission: true }),
      };
      await act(() =>
        addPreparingComposerImages(key, [{ id, name: file.name, file, hidden: false }]),
      );
      await page.getByRole("button", { name: "Update queued message", exact: true }).click();
      await expect
        .element(page.getByText("Sending once image is ready", { exact: true }))
        .toBeVisible();
      await act(() => {
        joinPreparedImagesToDraft(() =>
          useComposerDraftStore.getState().addImages(target, [
            {
              type: "image",
              id,
              name: file.name,
              mimeType: file.type,
              sizeBytes: file.size,
              file,
              previewUrl: `data:image/png;base64,${data}`,
            },
          ]),
        );
        removePreparingComposerImages(key, new Set([id]));
      });
    } else {
      await page.getByRole("button", { name: "Update queued message", exact: true }).click();
    }

    await expect
      .element(
        page.getByText("Remove [fixture-block] before sending this fixture draft.", {
          exact: true,
        }),
      )
      .toBeVisible();
    expect(
      dispatchedCommands().filter(
        (command) => command.type === "queued-run.edit" || command.type === "message.dispatch",
      ),
    ).toEqual([]);
    await expect.element(page.getByText("Editing in the composer", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Remove retained.txt", exact: true }))
      .toBeVisible();
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toContain(marker);
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.images).toHaveLength(
      mode === "deferred" ? 1 : 0,
    );
  },
);

it("prepares independently emitted context and retains it while its required codec is unavailable", async () => {
  await using _viewport = await desktopViewport();
  const selection = {
    format: 1 as const,
    selectedLayout: "t3/composer-layout/complete",
    plugins: [
      { enabled: true, release: contextCodecRelease() },
      { enabled: true, release: composerLayoutRelease() },
    ],
  };
  createTestFederationHost();
  let installed = await initializeFederatedUiPlugins(selection);
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("composer-context-codec", 1);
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
  await page.getByRole("button", { name: "Attach fixture context", exact: true }).click();
  await expect.element(editor).toHaveTextContent("Fixture build result");
  await act(() =>
    installed.registry.markUnavailable("t3/context-codec-fixture", new Error("Fixture unloaded")),
  );
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await expect
    .element(
      page
        .getByText(
          "A required context extension is unavailable. Restore the extension or remove its context item before sending.",
        )
        .first(),
    )
    .toBeVisible();
  await expect.element(editor).toHaveTextContent("Fixture build result");
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  await act(async () => {
    createTestFederationHost();
    installed = await initializeFederatedUiPlugins(selection);
  });
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter((command) => command.type === "message.dispatch"),
    ).toMatchObject([
      {
        type: "message.dispatch",
        context: {
          version: 1,
          records: [
            {
              kind: "plugin",
              pluginId: "t3/context-codec-fixture",
              codecId: "excerpt",
              required: true,
              prepared: {
                releaseId: "v1",
                text: "Frozen fixture build result",
                sources: [{ sourceId: "fixture-build", sourceRevision: "sha-1" }],
              },
            },
          ],
        },
      },
    ]),
  );
});

it("opens independent draft pages, searches their source, and retains thread scope in settings", async () => {
  await using _viewport = await desktopViewport();
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    plugins: [{ enabled: true, release: draftPagesRelease() }],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("draft-guide", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const source = installed.registry.getSnapshot().searchSources[0];
  expect(source).toBeDefined();
  const result = await source!.search({
    query: "blocked",
    scope: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
    signal: new AbortController().signal,
    limit: 10,
    invoke: async () => ({ ok: false, code: "unavailable", retryable: false }),
  });
  expect(result.results[0]?.pageId).toBe("t3/draft-pages-fixture/guide");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await act(() =>
    router.navigate({
      to: "/extensions/$",
      params: { _splat: "t3/draft-pages-fixture/guide" },
      search: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
    }),
  );
  await expect.element(page.getByRole("heading", { name: "Draft validation guide" })).toBeVisible();
  await expect
    .element(page.getByRole("paragraph").filter({ hasText: "Thread " + thread.id }))
    .toBeVisible();
  await page.getByRole("button", { name: "Draft guide preferences", exact: true }).click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(
      "/settings/extensions/t3/draft-pages-fixture/preferences",
    ),
  );
  expect(router.state.location.search).toMatchObject({
    environmentId: ENVIRONMENT_ID,
    threadId: thread.id,
  });
  await expect.element(page.getByRole("checkbox", { name: "Show draft example" })).toBeVisible();
  await expect
    .element(page.getByRole("heading", { name: "Draft guide preferences" }))
    .toBeVisible();
  expect(router.state.location.search.threadId).toBe(thread.id);
  await act(() =>
    installed.registry.markUnavailable("t3/draft-pages-fixture", new Error("fixture unloaded")),
  );
  await expect.element(page.getByText("This extension page is unavailable.")).toBeVisible();
});
