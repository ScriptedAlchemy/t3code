import { createMemoryHistory } from "@tanstack/react-router";
import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { pendingRequestFocusAtom } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthStandardClientScopes,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  RuntimeRequestId,
  TurnItemId,
  WS_METHODS,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type {
  PluginPageProps,
  WorkspaceActionResult,
  WorkspacePanelProps,
  WorkspaceResource,
  WorkspaceSourceLocation,
  WorkspaceSourceResult,
} from "@t3tools/plugin-api/ui";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { toastManager } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { selectSelectedRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { closeThreadPopout, openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  answerRpc,
  disconnectFakeSessions,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  updateFakeThread,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";
import { COMPOSER_TYPING_IDLE_MS } from "../chat/composerTypingGuard";
import { OPERATOR_ACTIVITY_IDLE_MS } from "./operatorActivity";
import { pluginPageLink } from "./pluginPageNavigation";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const pluginId = "example/request-workspace";
const contributionId = `${pluginId}/requests`;
const feature: FeaturePluginRelease = {
  format: 29,
  pluginId,
  releaseId: "v1",
  ...featureHostCompatibility,
  operations: [],
  contributions: [{ localId: "requests", kind: "workspace.panel", title: "Requests", order: 0 }],
  artifacts: {
    node: { entry: "file:///plugins/requests/mf-manifest.json", expose: "./feature" },
    web: { entry: "/federation/requests/mf-manifest.json", expose: "./ui" },
  },
};
const advertisedPlugin = {
  pluginId,
  releaseId: feature.releaseId,
  hostApiVersion: feature.hostApiVersion,
  operations: [],
  available: true,
  generation: "server-generation",
};
const otherProject = ProjectId.make("other-request-project");

function withRequest(
  thread: FakeThread,
  kind: "command" | "user_input" = "command",
  question = "What happens next?",
): FakeThread {
  const id = `${thread.id}-request-${thread.runtimeRequests?.length ?? 0}`;
  const source = thread.items.at(-1)!;
  const request = {
    id: RuntimeRequestId.make(id),
    kind,
    nodeId: NodeId.make(`${id}-node`),
    providerTurnId: null,
    nativeRequestRef: null,
    status: "pending",
    responseCapability: { type: "not_resumable", reason: "Provider session ended" },
    createdAt: source.updatedAt,
    resolvedAt: null,
  } satisfies OrchestrationV2RuntimeRequest;
  const item = {
    threadId: thread.id,
    runId: source.runId,
    nodeId: request.nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    startedAt: source.updatedAt,
    completedAt: null,
    updatedAt: source.updatedAt,
    id: TurnItemId.make(`${id}-item`),
    status: "waiting" as const,
    ordinal: source.ordinal + 1,
    requestId: request.id,
  };
  return {
    ...thread,
    runtimeRequests: [...(thread.runtimeRequests ?? []), request],
    items: [
      ...thread.items,
      kind === "user_input"
        ? {
            ...item,
            type: "user_input_request",
            questions: [
              {
                id: "next",
                header: "Next",
                question,
                options: [{ label: "Fixture option", description: "Synthetic choice" }],
              },
            ],
          }
        : { ...item, type: "approval_request", requestKind: kind, prompt: `Approve ${thread.id}` },
    ],
  };
}

function requestResource(thread: FakeThread): WorkspaceResource {
  return {
    environmentId: ENVIRONMENT_ID,
    threadId: thread.id,
    kind: "runtime-request",
    requestId: thread.runtimeRequests!.at(-1)!.id,
  };
}

function subagent(parent: FakeThread, child: FakeThread): OrchestrationV2Subagent {
  return {
    id: NodeId.make("activity-child-node"),
    threadId: parent.id,
    runId: parent.runs[0]!.id,
    parentNodeId: NodeId.make("activity-root-node"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: parent.modelSelection!.instanceId,
    providerThreadId: null,
    childThreadId: child.id,
    nativeTaskRef: null,
    prompt: "",
    title: child.title,
    model: null,
    status: "waiting",
    result: null,
    startedAt: parent.items[0]!.startedAt,
    completedAt: null,
    updatedAt: parent.items[0]!.updatedAt,
  };
}

async function installWorkspace(
  resources: ReadonlyArray<WorkspaceResource>,
  evidenceVersion: "1" | "2",
  surface: "workspace.panel" | "navigation.page" = "workspace.panel",
) {
  let openSource: ((input: WorkspaceSourceLocation) => Promise<WorkspaceSourceResult>) | undefined;
  const results: WorkspaceActionResult[] = [];
  const requests: ReturnType<WorkspacePanelProps["actions"]["openResource"]>[] = [];
  let retained: (() => Promise<WorkspaceActionResult>) | undefined;
  function Panel({ actions, operatorPresence, operatorActivity }: WorkspacePanelProps) {
    return (
      <>
        {resources.map((resource) => (
          <button
            key={`${resource.environmentId}:${resource.threadId}:${resource.kind}`}
            type="button"
            data-presence={operatorPresence}
            data-activity={operatorActivity && JSON.stringify(operatorActivity)}
            disabled={actions.canOpenResource?.(resource) === false}
            onClick={() => {
              const result = actions.openResource(resource);
              if (resource.kind === "runtime-request") requests.push(result);
              if (result.status === "pending")
                void result.result.then((outcome) => {
                  if (outcome.status === "completed") results.push(outcome);
                });
            }}
          >
            {`Open ${resource.threadId}`}
          </button>
        ))}
        {resources.some((resource) => resource.kind === "activity") && (
          <button type="button">Inspect local pull request</button>
        )}
      </>
    );
  }
  function ProjectPage({ actions }: PluginPageProps) {
    openSource = actions?.openSource;
    return resources
      .filter((resource) => resource.kind === "runtime-request")
      .map((resource) => (
        <button
          key={`${resource.environmentId}:${resource.threadId}`}
          type="button"
          disabled={!actions}
          onClick={() => {
            if (!actions) return;
            retained = () => actions.openRuntimeRequest(resource);
            void retained().then((result) => results.push(result));
          }}
        >{`Open ${resource.threadId}`}</button>
      ));
  }
  const workspace = await initializeFederatedFeaturePlugins(
    undefined,
    {
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            ...feature,
            contributions: [{ localId: "requests", kind: surface, title: "Requests", order: 0 }],
            projectWorkers: [
              { localId: "reader", version: 1, evidence: { version: evidenceVersion } },
            ],
          },
        },
      ],
    },
    async (release) => ({
      uiPlugin: {
        ...release,
        target: "web",
        contributions: [
          surface === "workspace.panel"
            ? { localId: "requests", kind: "workspace.panel", Component: Panel }
            : { localId: "requests", kind: "navigation.page", Component: ProjectPage },
        ],
      },
    }),
  );
  return {
    ...workspace,
    results,
    requests,
    source: () => openSource,
    repeat: () => retained?.(),
    [Symbol.dispose]: workspace.dispose,
  };
}

function openWorkspace(root: FakeThread) {
  useRightPanelStore
    .getState()
    .openPluginPanel(scopeThreadRef(ENVIRONMENT_ID, root.id), contributionId, "Requests");
}

async function workspaceRouter(root: FakeThread) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${root.id}`] }),
  );
  await router.load();
  return router;
}

function renderAppRoot(router: Awaited<ReturnType<typeof workspaceRouter>>) {
  // AppRoot mounts the fixture's router.
  return render(<AppRoot router={router} />, { router: false, locale: false });
}

async function desktopViewport(): Promise<AsyncDisposable> {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1440, 900);
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
}

function disconnectEnvironment(): AsyncDisposable {
  disconnectFakeSessions(
    new ConnectionBlockedError({ reason: "permission", detail: "Access revoked" }),
  );
  return {
    [Symbol.asyncDispose]: async () => {
      // The connection runtime outlives rendered apps. Restore this test's blocked
      // session before disposing its environment so later scenarios can connect.
      const state = environmentCatalog.stateAtom(ENVIRONMENT_ID);
      using _state = { [Symbol.dispose]: appAtomRegistry.mount(state) };
      const phase = () => AsyncResult.getOrElse(appAtomRegistry.get(state), () => null)?.phase;
      await vi.waitFor(() => expect(phase()).toBe("blocked"));
      expect(
        await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID),
      ).toMatchObject({ _tag: "Success" });
      await vi.waitFor(() => expect(phase()).toBe("connected"));
    },
  };
}

it("opens the exact project question and returns on Back or resolution before focus", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("project-page-root", 1);
  const target = withRequest(
    withRequest(
      {
        ...threadWithHistory("project-page-owner", 1),
        sideChatOf: root.id,
        olderSettled: true,
      },
      "user_input",
      "Earlier question",
    ),
    "user_input",
    "Exact project question",
  );
  using workspace = await installWorkspace([requestResource(target)], "2", "navigation.page");
  using _environment = installFakeEnvironment([root, target], {
    featurePlugins: [advertisedPlugin],
  });
  const memberships: ReadonlyArray<ThreadId>[] = [];
  using _membership = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
    ({ threadIds }: { threadIds: ReadonlyArray<ThreadId> }) => {
      memberships.push(threadIds);
      return Effect.succeed({ [target.id]: { title: target.title, projectId: PROJECT_ID } });
    },
  );
  const router = await workspaceRouter(root);
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() =>
    router.navigate(
      pluginPageLink(
        { id: contributionId, kind: "navigation.page" },
        { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
      ),
    ),
  );
  const origin = router.state.location.href;
  const open = screen.getByRole("button", { name: `Open ${target.id}` });
  const owner = scopeThreadRef(ENVIRONMENT_ID, target.id);
  await act(() => {
    const panels = useRightPanelStore.getState();
    panels.openFile(owner, "src/math.ts", 1);
    panels.setMaximized(owner, true);
  });
  await open.click();
  await expect.element(screen.getByText("Exact project question")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "math.ts" })).toBeVisible();
  await expect.element(screen.getByText("Earlier question")).not.toBeInTheDocument();
  const selector = `[data-chat-thread-key="${CSS.escape(scopedThreadKey(owner))}"] [data-runtime-request-id="${target.runtimeRequests![1]!.id}"]`;
  await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector(selector)));
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${target.id}`);
  expect(workspace.results).toEqual([{ status: "completed" }]);
  expect(memberships).toEqual([[target.id], [target.id]]);
  expect(await workspace.repeat()).toEqual({ status: "refused", reason: "inactive" });
  router.history.back();
  await expect.element(open).toBeEnabled();
  expect(router.state.location.href).toBe(origin);
  expect(await workspace.repeat()).toEqual({ status: "refused", reason: "inactive" });
  expect(memberships).toHaveLength(2);

  using failure = vi.spyOn(toastManager, "add").mockReturnValue("request-refused");
  {
    // Keep the owner live while its DOM cannot receive workspace focus.
    screen.container.dataset.workspaceUnavailable = "true";
    using _timers = fakeTimers();
    await open.click();
    await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
    expect(appAtomRegistry.get(pendingRequestFocusAtom)?.requestId).toBe(
      target.runtimeRequests![1]!.id,
    );
    await act(() => vi.advanceTimersByTime(2_000));
    expect(appAtomRegistry.get(pendingRequestFocusAtom)).toBeNull();
    delete screen.container.dataset.workspaceUnavailable;
  }
  expect(failure).not.toHaveBeenCalledWith({ type: "error", title: "Unavailable" });
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${target.id}`);
  await expect.element(screen.getByText("Exact project question")).toBeVisible();
  await expect.element(screen.getByText("Earlier question")).not.toBeInTheDocument();
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
  router.history.back();
  await expect.element(open).toBeEnabled();
  expect(router.state.location.href).toBe(origin);

  await openThreadPopout(owner);
  const popout = threadPopoutWindow(owner)?.document;
  if (!popout) throw new Error("The thread pop-out did not open.");
  await vi.waitFor(() => expect(popout.querySelector("[data-chat-thread-key]")).not.toBeNull());
  await open.click();
  await vi.waitFor(() => expect(popout.activeElement).toBe(popout.querySelector(selector)));
  expect(workspace.results.at(-1)).toEqual({ status: "completed", returnFocus: false });
  expect(router.state.location.href).toBe(origin);
  await act(() => closeThreadPopout(owner));

  using _resolution = {
    [Symbol.dispose]: router.subscribe("onBeforeNavigate", ({ toLocation }) => {
      if (toLocation.pathname !== `/${ENVIRONMENT_ID}/${target.id}`) return;
      const request = target.runtimeRequests![1]!;
      updateFakeThread({
        ...target,
        runtimeRequests: [
          target.runtimeRequests![0]!,
          { ...request, status: "resolved", resolvedAt: request.createdAt },
        ],
      });
    }),
  };
  (open.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(failure).toHaveBeenCalledWith({ type: "error", title: "Unavailable" }),
  );
  await vi.waitFor(() => expect(router.state.location.href).toBe(origin));
  await expect.element(open).toBeEnabled();
  await expect.element(screen.getByText("Earlier question")).not.toBeInTheDocument();
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it.each(["replacement", "keyboard", "revocation"] as const)(
  "respects %s while an approval is waiting for focus",
  async (change) => {
    await using _viewport = await desktopViewport();
    await page.viewport(840, 800);
    const root = threadWithHistory(`approval-origin-${change}`, 1);
    const target = withRequest(threadWithHistory(`approval-owner-${change}`, 1));
    const owner = scopeThreadRef(ENVIRONMENT_ID, target.id);
    using _workspace = await installWorkspace([requestResource(target)], "2", "navigation.page");
    let allowed = true;
    using _environment = installFakeEnvironment([root, target], {
      featurePlugins: [advertisedPlugin],
      sessionScopes: () => (allowed ? AuthStandardClientScopes : []),
    });
    using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () =>
      Effect.succeed({ [target.id]: { title: target.title, projectId: PROJECT_ID } }),
    );
    const router = await workspaceRouter(root);
    using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
    await using screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() =>
      router.navigate(
        pluginPageLink(
          { id: contributionId, kind: "navigation.page" },
          { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
        ),
      ),
    );
    const open = screen.getByRole("button", { name: `Open ${target.id}` });
    const approval = screen.getByRole("group", { name: "Command approval" });
    if (change === "replacement") {
      await act(() => {
        const panels = useRightPanelStore.getState();
        panels.openFile(owner, "src/math.ts", 1);
        panels.requestMaximize(owner);
      });
      await open.click();
      await expect.element(approval).toHaveFocus();
      router.history.back();
      await expect.element(open).toBeEnabled();
    }

    using failure = vi.spyOn(toastManager, "add").mockReturnValue("request-refused");
    const origin = router.state.location;
    screen.container.dataset.workspaceUnavailable = "true";
    await open.click();
    await expect.element(approval).toBeVisible();
    expect(appAtomRegistry.get(pendingRequestFocusAtom)?.requestId).toBe(
      target.runtimeRequests![0]!.id,
    );
    const destination = router.state.location;
    if (change === "revocation") {
      const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
      using reset = new DisposableStack();
      reset.defer(() => {
        allowed = true;
        appAtomRegistry.refresh(session);
      });
      allowed = false;
      await act(() => appAtomRegistry.refresh(session));
      await vi.waitFor(() =>
        expect(AsyncResult.getOrElse(appAtomRegistry.get(session), () => null)?.scopes).toEqual([]),
      );
      delete screen.container.dataset.workspaceUnavailable;
      await vi.waitFor(() =>
        expect(router.state.location.state.__TSR_key).toBe(origin.state.__TSR_key),
      );
      expect(failure).toHaveBeenCalledWith({ type: "error", title: "Unavailable" });
      expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(
        false,
      );
      return;
    }
    if (change === "replacement") await act(() => router.history.replace(destination.href));
    else {
      await userEvent.keyboard("{Tab}");
      expect(appAtomRegistry.get(pendingRequestFocusAtom)).toBeNull();
    }
    const replacement = router.state.location.state.__TSR_key;
    if (change === "replacement") expect(replacement).not.toBe(destination.state.__TSR_key);
    else expect(replacement).toBe(destination.state.__TSR_key);
    const request = target.runtimeRequests![0]!;
    updateFakeThread({
      ...target,
      runtimeRequests: [{ ...request, status: "resolved", resolvedAt: request.createdAt }],
    });
    await vi.waitFor(() => expect(appAtomRegistry.get(pendingRequestFocusAtom)).toBeNull());
    delete screen.container.dataset.workspaceUnavailable;
    await expect.element(approval).not.toBeInTheDocument();
    await expect.element(screen.getByText(`${target.id}: question 0`)).toBeVisible();
    expect(failure).not.toHaveBeenCalledWith({ type: "error", title: "Unavailable" });
    expect(router.state.location.state.__TSR_key).toBe(replacement);
    expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
  },
);

it("does not grant project request navigation to a page without execution evidence", async () => {
  const root = threadWithHistory("project-page-no-evidence", 1);
  const target = withRequest(threadWithHistory("project-page-no-evidence-owner", 1));
  using _workspace = await installWorkspace([requestResource(target)], "1", "navigation.page");
  using _environment = installFakeEnvironment([root, target], {
    featurePlugins: [advertisedPlugin],
  });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() =>
    router.navigate(
      pluginPageLink(
        { id: contributionId, kind: "navigation.page" },
        { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
      ),
    ),
  );
  await expect.element(screen.getByRole("button", { name: `Open ${target.id}` })).toBeDisabled();
});

it.each([
  "foreign-environment",
  "foreign",
  "denied",
  "permission-revoked",
  "resolved",
  "left-page",
  "unregistered",
  "disconnected",
] as const)("keeps project request navigation from using %s evidence", async (change) => {
  const root = threadWithHistory(`project-page-${change}`, 1);
  const target = withRequest(threadWithHistory(`project-page-${change}-owner`, 1));
  using workspace = await installWorkspace(
    [
      change === "foreign-environment"
        ? { ...requestResource(target), environmentId: "foreign-environment" }
        : requestResource(target),
    ],
    "2",
    "navigation.page",
  );
  let allowed = true;
  using _environment = installFakeEnvironment([root, target], {
    featurePlugins: [advertisedPlugin],
    sessionScopes: () => (allowed ? AuthStandardClientScopes : []),
  });
  await using connections = new AsyncDisposableStack();
  const confirming = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  let reads = 0;
  const rows = { [target.id]: { title: target.title, projectId: PROJECT_ID } };
  using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () => {
    if (++reads === 1)
      return Effect.succeed(
        change === "foreign"
          ? { [target.id]: { title: target.title, projectId: otherProject } }
          : rows,
      );
    if (change === "denied") return Effect.fail({ _tag: "PermissionDenied" } as const);
    confirming.resolve();
    return Effect.promise(() => reply.promise).pipe(
      Effect.as(rows),
      Effect.onInterrupt(() => Effect.sync(() => cancelled.resolve())),
    );
  });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() =>
    router.navigate(
      pluginPageLink(
        { id: contributionId, kind: "navigation.page" },
        { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
      ),
    ),
  );
  const origin = router.state.location.href;
  await screen.getByRole("button", { name: `Open ${target.id}` }).click();
  const revoked = change === "left-page" || change === "unregistered" || change === "disconnected";
  if (change === "resolved" || change === "permission-revoked" || revoked) {
    await confirming.promise;
    if (revoked) {
      await act(async () => {
        if (change === "left-page") {
          await router.navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: ENVIRONMENT_ID, threadId: root.id },
          });
        } else if (change === "unregistered") {
          workspace.registry.markUnavailable(pluginId, new Error("Disabled in host"));
        } else {
          connections.use(disconnectEnvironment());
        }
      });
      await cancelled.promise;
    } else if (change === "permission-revoked") {
      const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
      connections.defer(() => {
        allowed = true;
        appAtomRegistry.refresh(session);
      });
      allowed = false;
      await act(() => appAtomRegistry.refresh(session));
      await vi.waitFor(() =>
        expect(AsyncResult.getOrElse(appAtomRegistry.get(session), () => null)?.scopes).toEqual([]),
      );
    } else {
      const request = target.runtimeRequests![0]!;
      updateFakeThread({
        ...target,
        runtimeRequests: [{ ...request, status: "resolved", resolvedAt: request.createdAt }],
      });
      await vi.waitFor(() =>
        expect(
          Option.getOrNull(
            appAtomRegistry.get(
              environmentThreadDetails.stateAtom(scopeThreadRef(ENVIRONMENT_ID, target.id)),
            ).data,
          )?.runtimeRequests[0]?.status,
        ).toBe("resolved"),
      );
    }
    reply.resolve();
  }
  await vi.waitFor(() =>
    expect(workspace.results).toEqual([
      {
        status: "refused",
        reason: revoked
          ? "inactive"
          : change === "foreign-environment"
            ? "scope-mismatch"
            : change === "permission-revoked"
              ? "permission-denied"
              : "unavailable",
      },
    ]),
  );
  expect(router.state.location.href).toBe(
    change === "left-page" ? `/${ENVIRONMENT_ID}/${root.id}` : origin,
  );
  if (change === "foreign-environment") expect(reads).toBe(0);
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it("exposes recent input only while this thread owns focus in the visible window", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("presence-root", 1);
  using _workspace = await installWorkspace(
    [{ kind: "activity", threadId: root.id, environmentId: ENVIRONMENT_ID, itemId: "example" }],
    "1",
  );
  using _environment = installFakeEnvironment([root], { featurePlugins: [advertisedPlugin] });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));
  const panel = screen.getByRole("button", { name: `Open ${root.id}` });
  await expect.element(panel).toBeVisible();
  const editor = screen.getByRole("textbox", { name: `Message ${root.title}` });
  await editor.click();
  await expect.element(panel).toHaveAttribute("data-presence", "focused");
  expect(panel.element().getAttribute("data-activity")).toBe('{"kind":"focused"}');
  await act(() => editor.element().dispatchEvent(new InputEvent("input", { bubbles: true })));
  expect(panel.element().getAttribute("data-presence")).toBe("focused");
  await userEvent.keyboard("a");
  await expect.element(panel).toHaveAttribute("data-presence", "composing");
  expect(panel.element().getAttribute("data-activity")).toBe('{"kind":"composing"}');

  const other = document.createElement("form");
  other.dataset.chatComposerForm = "true";
  const input = document.createElement("input");
  input.dataset.testid = "composer-editor";
  other.append(input);
  document.body.append(other);
  using _other = { [Symbol.dispose]: () => other.remove() };
  for (const [threadKey, projectId] of [
    [scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, root.id)), otherProject],
    [`${ENVIRONMENT_ID}:other-thread`, PROJECT_ID],
    [`other-environment:${root.id}`, PROJECT_ID],
  ] as const) {
    other.dataset.chatThreadKey = threadKey;
    other.dataset.chatProjectId = projectId;
    await act(() => input.focus());
    await userEvent.keyboard("x");
    await expect.element(panel).not.toHaveAttribute("data-presence");
    expect(panel.element().hasAttribute("data-activity")).toBe(false);
    await editor.click();
    await expect.element(panel).toHaveAttribute("data-presence", "focused");
  }

  using _timers = fakeTimers();
  const insert = () => act(() => document.execCommand("insertText", false, "a"));
  await insert();
  expect(panel.element().getAttribute("data-presence")).toBe("composing");
  await act(() => vi.advanceTimersByTime(COMPOSER_TYPING_IDLE_MS - 1));
  await insert();
  await act(() => vi.advanceTimersByTime(1));
  expect(panel.element().getAttribute("data-presence")).toBe("composing");
  await act(() => vi.advanceTimersByTime(COMPOSER_TYPING_IDLE_MS));
  expect(panel.element().getAttribute("data-presence")).toBe("focused");

  await insert();
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(panel.element().hasAttribute("data-presence")).toBe(false);
  expect(panel.element().hasAttribute("data-activity")).toBe(false);
  visibility.mockReturnValue("visible");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(panel.element().getAttribute("data-presence")).toBe("focused");

  await insert();
  using focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await act(() => window.dispatchEvent(new Event("blur")));
  expect(panel.element().hasAttribute("data-presence")).toBe(false);
  expect(panel.element().hasAttribute("data-activity")).toBe(false);
  focus.mockReturnValue(true);
  await act(() => window.dispatchEvent(new Event("focus")));
  expect(panel.element().getAttribute("data-presence")).toBe("focused");
});

it("withdraws operator presence when workspace permissions are revoked", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("presence-forbidden", 1);
  using _workspace = await installWorkspace(
    [{ kind: "activity", threadId: root.id, environmentId: ENVIRONMENT_ID, itemId: "example" }],
    "1",
  );
  let allowed = true;
  using _environment = installFakeEnvironment([root], {
    featurePlugins: [advertisedPlugin],
    sessionScopes: () => (allowed ? AuthStandardClientScopes : []),
  });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));
  const panel = screen.getByRole("button", { name: `Open ${root.id}` });
  await expect.element(panel).toBeVisible();
  const column = document.querySelector<HTMLElement>('[data-workspace-area="conversation"]')!;
  await act(() => column.focus());
  await expect.element(panel).toHaveAttribute("data-presence", "focused");
  using _restore = {
    [Symbol.dispose]() {
      allowed = true;
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
    },
  };
  allowed = false;
  await act(() => appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID)));
  await expect.element(panel).not.toHaveAttribute("data-presence");
  expect(panel.element().hasAttribute("data-activity")).toBe(false);
  expect(document.activeElement).toBe(column);
});

it("keeps presence with the visible thread across project switches, app pages and reconnects", async () => {
  await using _viewport = await desktopViewport();
  const first = threadWithHistory("presence-first", 1);
  const second = { ...threadWithHistory("presence-second", 1), projectId: otherProject };
  using _workspace = await installWorkspace(
    [{ kind: "activity", threadId: first.id, environmentId: ENVIRONMENT_ID, itemId: "example" }],
    "1",
  );
  using _environment = installFakeEnvironment([first, second], {
    featurePlugins: [advertisedPlugin],
    extraProjects: [{ id: otherProject, title: "Other project" }],
  });
  const router = await workspaceRouter(first);
  await using screen = await renderAppRoot(router);
  await using connections = new AsyncDisposableStack();
  await expect.element(screen.getByText(`${first.id}: question 0`)).toBeVisible();
  await act(() => {
    openWorkspace(first);
    openWorkspace(second);
  });
  const panel = screen.getByRole("button", { name: `Open ${first.id}` });
  await expect.element(panel).toBeVisible();
  const owner = () =>
    panel
      .element()
      .closest("[data-operator-owner-project-id]")
      ?.getAttribute("data-operator-owner-project-id");
  const editor = (thread: FakeThread) =>
    screen.getByRole("textbox", { name: `Message ${thread.title}` });
  const show = (thread: FakeThread) =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
    });
  await editor(first).click();
  await userEvent.keyboard("a");
  await expect.element(panel).toHaveAttribute("data-presence", "composing");

  await act(() => show(second));
  await expect.element(editor(second)).toHaveFocus();
  await expect.element(panel).toHaveAttribute("data-presence", "focused");
  expect(owner()).toBe(otherProject);
  await act(async () => {
    void show(first);
    void show(second);
    await show(first);
  });
  await expect.element(editor(first)).toHaveFocus();
  await expect.element(panel).toHaveAttribute("data-presence", "focused");
  expect(owner()).toBe(PROJECT_ID);

  await userEvent.keyboard("b");
  await expect.element(panel).toHaveAttribute("data-presence", "composing");
  const retained = panel.element();
  await act(() => router.navigate({ to: "/settings" }));
  await vi.waitFor(() => expect(retained.closest("[inert]")).not.toBeNull());
  expect(retained.hasAttribute("data-presence")).toBe(false);
  expect(retained.hasAttribute("data-activity")).toBe(false);
  await act(() => router.history.back());
  await editor(first).click();
  await expect.element(panel).toHaveAttribute("data-presence", "focused");

  await userEvent.keyboard("c");
  await expect.element(panel).toHaveAttribute("data-presence", "composing");
  await act(() => {
    connections.use(disconnectEnvironment());
  });
  await expect.element(panel).not.toHaveAttribute("data-presence");
  expect(panel.element().hasAttribute("data-activity")).toBe(false);
  await connections.disposeAsync();
  await expect.element(panel).toHaveAttribute("data-presence", "focused");
});

it("scopes marked operator activity to the focused workspace and accepts non-focusable views", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("activity-root", 1);
  using _workspace = await installWorkspace(
    [{ kind: "activity", threadId: root.id, environmentId: ENVIRONMENT_ID, itemId: "example" }],
    "1",
  );
  using _environment = installFakeEnvironment([root], { featurePlugins: [advertisedPlugin] });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));
  const panel = screen.getByRole("button", { name: `Open ${root.id}` });
  await expect.element(panel).toBeVisible();

  const owner = document.createElement("div");
  owner.dataset.operatorOwnerThreadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, root.id));
  owner.dataset.operatorOwnerProjectId = PROJECT_ID;
  owner.style.cssText = "position: fixed; top: 0; left: 0; z-index: 9999";
  const file = document.createElement("div");
  file.dataset.operatorActivity = "file";
  file.dataset.operatorPath = "src/math.ts";
  file.textContent = "Operator file";
  const pr = document.createElement("button");
  pr.dataset.operatorActivity = "pr";
  pr.dataset.operatorNumber = "42";
  pr.textContent = "Operator pull request";
  owner.append(file, pr);
  document.body.append(owner);
  using _owner = { [Symbol.dispose]: () => owner.remove() };

  await page.getByText("Operator file", { exact: true }).click();
  expect(panel.element().getAttribute("data-activity")).toBe(
    '{"kind":"file","path":"src/math.ts"}',
  );
  expect(panel.element().hasAttribute("data-presence")).toBe(false);
  await act(() => {
    file.dataset.operatorPath = "../private.txt";
  });
  await expect.element(panel).toHaveAttribute("data-activity", '{"kind":"file"}');
  await act(() => pr.focus());
  await expect.element(panel).toHaveAttribute("data-activity", '{"kind":"pr","number":42}');
  await act(() => {
    owner.dataset.operatorOwnerProjectId = otherProject;
  });
  await expect.element(panel).not.toHaveAttribute("data-activity");
  await act(() => {
    owner.dataset.operatorOwnerProjectId = PROJECT_ID;
  });
  await expect.element(panel).toHaveAttribute("data-activity", '{"kind":"pr","number":42}');
  await act(() => {
    pr.dataset.operatorActivity = "sent";
  });
  await expect.element(panel).not.toHaveAttribute("data-activity");

  const child = threadWithHistory("activity-child", 1);
  const sidePane = document.createElement("section");
  sidePane.dataset.sideChatPane = child.id;
  sidePane.dataset.operatorActivity = "subagent";
  sidePane.dataset.operatorThreadId = child.id;
  const childColumn = document.createElement("div");
  childColumn.dataset.chatColumn = "";
  childColumn.dataset.chatThreadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, child.id));
  childColumn.dataset.chatProjectId = PROJECT_ID;
  const childControl = document.createElement("button");
  childColumn.append(childControl);
  sidePane.append(childColumn);
  owner.append(sidePane);
  await act(() => childControl.focus());
  const subagentActivity = '{"kind":"subagent","targetThreadId":"activity-child"}';
  await expect.element(panel).toHaveAttribute("data-activity", subagentActivity);
  expect(panel.element().hasAttribute("data-presence")).toBe(false);
  await act(() => {
    childColumn.dispatchEvent(
      new CustomEvent("t3:operator-action", { bubbles: true, detail: { kind: "approved" } }),
    );
  });
  expect(panel.element().getAttribute("data-activity")).toBe(subagentActivity);
  await act(() => {
    childColumn.dataset.chatProjectId = otherProject;
  });
  await expect.element(panel).not.toHaveAttribute("data-activity");

  const localPullRequest = screen.getByRole("button", { name: "Inspect local pull request" });
  await localPullRequest.click();
  await expect.element(localPullRequest).toHaveFocus();
  await expect.element(panel).toHaveAttribute("data-activity", '{"kind":"focused"}');
  expect(panel.element().hasAttribute("data-presence")).toBe(false);
});

it("reports only supported actions from the owning chat column and expires them", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("operator-action-root", 1);
  using _workspace = await installWorkspace(
    [{ kind: "activity", threadId: root.id, environmentId: ENVIRONMENT_ID, itemId: "example" }],
    "1",
  );
  using _environment = installFakeEnvironment([root], { featurePlugins: [advertisedPlugin] });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));
  const panel = screen.getByRole("button", { name: `Open ${root.id}` });
  await expect.element(panel).toBeVisible();
  const editor = screen.getByRole("textbox", { name: `Message ${root.title}` });
  await editor.click();
  await expect.element(panel).toHaveAttribute("data-presence", "focused");
  const column = editor.element().closest("[data-chat-column]")!;
  const action = (target: Element, kind: string) =>
    act(() => {
      target.dispatchEvent(
        new CustomEvent("t3:operator-action", { bubbles: true, detail: { kind } }),
      );
    });
  await action(editor.element(), "sent");
  await action(column, "terminal");
  expect(panel.element().getAttribute("data-activity")).toBe('{"kind":"focused"}');

  using _timers = fakeTimers();
  await action(column, "sent");
  expect(panel.element().getAttribute("data-activity")).toBe('{"kind":"sent"}');
  expect(panel.element().getAttribute("data-presence")).toBe("focused");
  await act(() => vi.advanceTimersByTime(OPERATOR_ACTIVITY_IDLE_MS));
  expect(panel.element().getAttribute("data-activity")).toBe('{"kind":"focused"}');
  await action(column, "approved");
  expect(panel.element().getAttribute("data-activity")).toBe('{"kind":"approved"}');
  using focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await act(() => window.dispatchEvent(new Event("blur")));
  await action(column, "sent");
  expect(panel.element().hasAttribute("data-activity")).toBe(false);
  focus.mockReturnValue(true);
  await act(() => window.dispatchEvent(new Event("focus")));
  expect(panel.element().getAttribute("data-activity")).toBe('{"kind":"focused"}');

  await act(() => (editor.element() as HTMLElement).blur());
  expect(document.activeElement).toBe(document.body);
  await action(column, "approved");
  expect(panel.element().getAttribute("data-activity")).toBe('{"kind":"approved"}');
  expect(panel.element().hasAttribute("data-presence")).toBe(false);
  await act(() => vi.advanceTimersByTime(OPERATOR_ACTIVITY_IDLE_MS));
  expect(panel.element().getAttribute("data-activity")).not.toBe('{"kind":"approved"}');

  const wrongColumn = document.createElement("div");
  wrongColumn.dataset.chatColumn = "";
  wrongColumn.dataset.chatThreadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, root.id));
  wrongColumn.dataset.chatProjectId = otherProject;
  document.body.append(wrongColumn);
  using _wrongColumn = { [Symbol.dispose]: () => wrongColumn.remove() };
  await act(() => (document.activeElement as HTMLElement).blur());
  expect(document.activeElement).toBe(document.body);
  await action(wrongColumn, "sent");
  expect(panel.element().getAttribute("data-activity")).not.toBe('{"kind":"sent"}');
});

it("opens sibling, deep and root-owned requests from a nested agent's workspace", async () => {
  await using _viewport = await desktopViewport();
  const lead = withRequest(withRequest(threadWithHistory("request-lead", 1)));
  const parent = { ...threadWithHistory("request-family", 1), providerSubagentOf: lead.id };
  const root = { ...threadWithHistory("project-request-root", 1), providerSubagentOf: parent.id };
  const sibling = withRequest({
    ...threadWithHistory("unlisted-sibling", 1),
    sideChatOf: parent.id,
    olderSettled: true,
  });
  const branch = { ...threadWithHistory("unlisted-branch", 1), sideChatOf: sibling.id };
  const deep = withRequest(
    withRequest(
      { ...threadWithHistory("unlisted-deep", 1), sideChatOf: branch.id, olderSettled: true },
      "user_input",
      "Earlier question",
    ),
    "user_input",
  );
  using _workspace = await installWorkspace([sibling, deep, lead].map(requestResource), "2");
  using _environment = installFakeEnvironment([root, parent, lead, sibling, branch, deep], {
    featurePlugins: [advertisedPlugin],
  });
  using _membership = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
    ({ threadIds }: { threadIds: ReadonlyArray<ThreadId> }) =>
      Effect.succeed(
        Object.fromEntries(threadIds.map((id) => [id, { title: id, projectId: PROJECT_ID }])),
      ),
  );
  const router = await workspaceRouter(root);
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));

  await expect.element(screen.getByRole("button", { name: `Open ${sibling.id}` })).toBeEnabled();
  await screen.getByRole("button", { name: `Open ${sibling.id}` }).click();
  const siblingNotice = screen.getByText(
    "Provider process is gone. Interrupt or restart the run to respond.",
  );
  await expect.element(siblingNotice).toBeVisible();
  const siblingSelector = `[data-side-chat-pane="${sibling.id}"] [data-runtime-request-id="${sibling.runtimeRequests![0]!.id}"]`;
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(document.querySelector(siblingSelector)),
  );

  await screen.getByRole("button", { name: "Requests", exact: true }).click();
  const openDeep = screen.getByRole("button", { name: `Open ${deep.id}` });
  await expect.element(screen.getByRole("button", { name: `Open ${sibling.id}` })).toHaveFocus();
  await userEvent.keyboard("{Tab}");
  await expect.element(openDeep).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("What happens next?")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Fixture option/ })).toBeDisabled();
  const deepSelector = `[data-side-chat-pane="${deep.id}"] [data-runtime-request-id="${deep.runtimeRequests![1]!.id}"]`;
  await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector(deepSelector)));
  await expect.element(screen.getByText("Earlier question")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Requests", exact: true }).click();
  await expect.element(openDeep).toHaveFocus();

  const openLead = screen.getByRole("button", { name: `Open ${lead.id}` });
  await userEvent.keyboard("{Tab}");
  await expect.element(openLead).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const leadApproval = `[data-side-chat-pane="${lead.id}"] [data-runtime-request-id="${lead.runtimeRequests![1]!.id}"]`;
  await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector(leadApproval)));
  await screen.getByRole("button", { name: `Close ${lead.title}` }).click();
  await expect.element(openLead).toHaveFocus();

  // The desktop host draws a popped-out thread in a separate document, never in the side pane.
  const ref = scopeThreadRef(ENVIRONMENT_ID, sibling.id);
  await openThreadPopout(ref);
  const popout = threadPopoutWindow(ref)?.document;
  expect(popout).toBeDefined();
  if (!popout) throw new Error("The thread pop-out did not open.");
  const approval = `[data-runtime-request-id="${sibling.runtimeRequests![0]!.id}"]`;
  await vi.waitFor(() => expect(popout.querySelector(approval)).not.toBeNull());
  await screen.getByRole("button", { name: `Open ${sibling.id}` }).click();
  await vi.waitFor(() => expect(popout.activeElement).toBe(popout.querySelector(approval)));
  const result = _workspace.requests.at(-1);
  expect(result?.status === "pending" ? await result.result : result).toEqual({
    status: "completed",
    returnFocus: false,
  });
  await expect.element(openDeep).toBeVisible();
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

async function holdSourceReveal(stack: DisposableStack, target: FakeThread, path: string) {
  const { VirtualizedFile } = await import("@pierre/diffs");
  const scrolling = Promise.withResolvers<() => void>();
  stack.use(
    vi
      .spyOn(VirtualizedFile.prototype, "scrollToLine")
      .mockImplementation((_line, _align, done) => scrolling.resolve(() => done("cancelled"))),
  );
  stack.use(
    answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
      Effect.succeed({
        thread: { id: target.id, projectId: PROJECT_ID, deletedAt: null, worktreePath: null },
      }),
    ),
  );
  const contents = "first\nsecond\nthird";
  const checkoutDigest = "1".repeat(64);
  stack.use(
    answerRpc(WS_METHODS.projectsReadFile, () =>
      Effect.succeed({
        relativePath: path,
        sourceIdentity: {
          checkoutDigest,
          sha256: "796c06772295d9604559518dc7fd2e3a2bc14970902a6fda43d636b29d6b27fc",
        },
        contents,
        byteLength: contents.length,
        truncated: false,
      }),
    ),
  );
  const notice = stack.use(vi.spyOn(toastManager, "add").mockReturnValue("source-refused"));
  return { checkoutDigest, scrolling: scrolling.promise, notice };
}

it.each([
  { outcome: "restores the exact project page", change: "cancel" },
  { outcome: "returns after the owner disappears", change: "deleted" },
  { outcome: "keeps a newer navigation to the same thread", change: "replace" },
])("$outcome when a project source reveal fails after navigation", async ({ change }) => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory(`source-origin-${change}`, 1);
  const target = threadWithHistory(`source-destination-${change}`, 1);
  using workspace = await installWorkspace(
    [requestResource(withRequest(target))],
    "2",
    "navigation.page",
  );
  using _environment = installFakeEnvironment([root, target], {
    featurePlugins: [advertisedPlugin],
  });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() =>
    router.navigate(
      pluginPageLink(
        { id: contributionId, kind: "navigation.page" },
        { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
        "symbol:workshop",
      ),
    ),
  );
  const open = screen.getByRole("button", { name: `Open ${target.id}` });
  await expect.element(open).toBeEnabled();
  const origin = router.state.location;
  const path = "src/workshop.ts";
  using stack = new DisposableStack();
  const { scrolling, checkoutDigest, notice } = await holdSourceReveal(stack, target, path);
  const result = workspace.source()!({
    kind: "workspace",
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    threadId: target.id,
    path,
    line: 2,
    checkoutDigest,
  });
  const dialog = page.getByRole("dialog", { name: /workshop.ts:2/ });
  await expect.element(dialog).toBeVisible();
  const cancel = await scrolling;
  const destination = router.state.location;
  expect(destination.pathname).toBe(`/${ENVIRONMENT_ID}/${target.id}`);
  if (change === "replace") {
    await act(() => router.history.replace(destination.href));
    expect(router.state.location.state.__TSR_key).not.toBe(destination.state.__TSR_key);
  } else if (change === "deleted") {
    await act(() => updateFakeThread({ ...target, deleted: true }));
    const owner = environmentThreadDetails.quietThreadAtom(
      scopeThreadRef(ENVIRONMENT_ID, target.id),
    );
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(owner)?.projection.thread.deletedAt).toBeTruthy(),
    );
  }
  const expected = change === "replace" ? router.state.location : origin;
  await act(cancel);
  expect(await result).toEqual({ status: "refused", reason: "unavailable" });
  await expect.element(dialog).not.toBeInTheDocument();
  if (change === "replace") {
    await expect.element(screen.getByText(`${target.id}: question 0`)).toBeVisible();
    expect(notice).not.toHaveBeenCalledWith({ type: "error", title: "Unavailable" });
  } else {
    expect(notice).toHaveBeenCalledWith({ type: "error", title: "Unavailable" });
    await expect.element(open).toBeEnabled();
  }
  expect(router.state.location.href).toBe(expected.href);
  expect(router.state.location.state.__TSR_key).toBe(expected.state.__TSR_key);
});

it("checks the project checkout and current file bytes before revealing a source line", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("source-project", 1);
  const target = threadWithHistory("source-owner", 1);
  const linked = "/workspace/linked";
  let worktreePath: string | null = linked;
  using workspace = await installWorkspace(
    [requestResource(withRequest(target))],
    "2",
    "navigation.page",
  );
  using _environment = installFakeEnvironment([root, target], {
    featurePlugins: [advertisedPlugin],
  });
  const owner = () => ({
    thread: { id: target.id, projectId: PROJECT_ID, deletedAt: null, worktreePath },
  });
  using _owner = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed(owner()),
  );
  const path = "src/workshop.ts";
  const original = "796c06772295d9604559518dc7fd2e3a2bc14970902a6fda43d636b29d6b27fc";
  const edited = "9068c607ec3002dacb4d1ddd851c38cdb13601e3b0e928cfb6121748678bf82c";
  const reads: string[] = [];
  let moveDuringRead = false;
  using _file = answerRpc(
    WS_METHODS.projectsReadFile,
    (input: { cwd: string; relativePath: string; includeSourceIdentity?: boolean }) => {
      const { cwd, relativePath } = input;
      if (relativePath === path) {
        reads.push(cwd);
        if (moveDuringRead) worktreePath = null;
      }
      const contents = cwd === linked ? "first\nsecond\nthird" : "first\nedited\nthird";
      return Effect.succeed({
        relativePath,
        sourceIdentity: input.includeSourceIdentity && {
          checkoutDigest: (cwd === linked ? "0" : "1").repeat(64),
          sha256: cwd === linked ? original : edited,
        },
        contents,
        byteLength: contents.length,
        truncated: false,
      });
    },
  );
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() =>
    router.navigate(
      pluginPageLink(
        { id: contributionId, kind: "navigation.page" },
        { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
      ),
    ),
  );
  await expect.element(screen.getByRole("button", { name: `Open ${target.id}` })).toBeEnabled();
  const open = workspace.source()!;
  const source = {
    kind: "workspace",
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    threadId: target.id,
    path,
    line: 2,
    checkoutDigest: "1".repeat(64),
    sha256: edited,
  } as const;
  expect(await open({ ...source, sha256: original })).toMatchObject({
    status: "refused",
    reason: "scope-mismatch",
  });
  moveDuringRead = true;
  expect(await open({ ...source, checkoutDigest: "0".repeat(64), sha256: original })).toEqual({
    status: "refused",
    reason: "scope-mismatch",
  });
  const reading = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let superseded: Promise<WorkspaceSourceResult>;
  {
    using _held = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => {
      reading.resolve();
      return Effect.promise(() => reply.promise).pipe(Effect.as(owner()));
    });
    superseded = open(source);
    await reading.promise;
  }
  expect(await open({ ...source, sha256: original })).toEqual({
    status: "refused",
    reason: "source-changed",
  });
  reply.resolve();
  expect(await superseded).toEqual({ status: "refused", reason: "inactive" });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(await open(source)).toEqual({ status: "completed" });
  await expect.element(page.getByRole("dialog", { name: /workshop.ts:2/ })).toBeVisible();
  const row = document
    .querySelector('[role="dialog"] diffs-container')
    ?.shadowRoot?.querySelector('[data-file-link-reveal][data-line="2"]');
  expect(row?.textContent).toContain("edited");
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${target.id}`);
  expect(await open(source)).toMatchObject({ status: "refused", reason: "inactive" });
  expect(reads).toEqual([linked, linked, "/workspace/render", "/workspace/render"]);
});

it("reveals a child file and returns keyboard focus to the requesting panel", async () => {
  await using _viewport = await desktopViewport();
  const parent = threadWithHistory("source-parent", 1);
  const child = { ...threadWithHistory("source-child", 1), sideChatOf: parent.id };
  const root = { ...parent, subagents: [subagent(parent, child)] };
  const path = "src/workshop.ts";
  using workspace = await installWorkspace(
    [{ kind: "file", environmentId: ENVIRONMENT_ID, threadId: child.id, path, line: 82 }],
    "1",
  );
  using _environment = installFakeEnvironment([root, child], {
    featurePlugins: [advertisedPlugin],
  });
  using _owner = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({
      thread: { id: child.id, projectId: PROJECT_ID, deletedAt: null, worktreePath: null },
    }),
  );
  const contents = Array.from({ length: 150 }, (_, i) => `const row${i + 1} = true;`).join("\n");
  using _file = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({ relativePath: path, contents, byteLength: contents.length, truncated: false }),
  );
  const router = await workspaceRouter(root);
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));
  const open = screen.getByRole("button", { name: `Open ${child.id}` });
  await open.click();
  await expect.element(page.getByRole("dialog", { name: /src\/workshop.ts:82/ })).toBeVisible();
  await vi.waitFor(
    () => {
      const row = document
        .querySelector('[role="dialog"] diffs-container')
        ?.shadowRoot?.querySelector('[data-file-link-reveal][data-line="82"]');
      expect(row?.textContent).toContain("row82");
      expect(workspace.results).toEqual([{ status: "completed" }]);
    },
    { timeout: 5000 },
  );
  await userEvent.keyboard("{Escape}");
  await screen.getByRole("button", { name: `Close ${child.title}` }).click();
  await expect.element(open).toHaveFocus();
});

it.each(["current", "another-tab", "reselected", "permission-revoked"] as const)(
  "recovers a failed child file reveal only while the destination is current (%s)",
  async (change) => {
    await using _viewport = await desktopViewport();
    const parent = threadWithHistory(`source-parent-${change}`, 1);
    const child = { ...threadWithHistory(`source-child-${change}`, 1), sideChatOf: parent.id };
    const root = { ...parent, subagents: [subagent(parent, child)] };
    const sibling = threadWithHistory(`source-sibling-${change}`, 1);
    const path = "src/workshop.ts";
    using workspace = await installWorkspace(
      [{ kind: "file", environmentId: ENVIRONMENT_ID, threadId: child.id, path, line: 2 }],
      "1",
    );
    let allowed = true;
    using _environment = installFakeEnvironment([root, child, sibling], {
      featurePlugins: [advertisedPlugin],
      sessionScopes: () => (allowed ? AuthStandardClientScopes : []),
    });
    const router = await workspaceRouter(root);
    using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
    await using screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() => openWorkspace(root));
    const ref = scopeThreadRef(ENVIRONMENT_ID, root.id);
    const selected = () =>
      selectSelectedRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref);
    using restore = new DisposableStack();
    const { scrolling, notice } = await holdSourceReveal(restore, child, path);
    const open = screen.getByRole("button", { name: `Open ${child.id}` });
    await open.click();
    const dialog = page.getByRole("dialog", { name: /src\/workshop.ts:2/ });
    await expect.element(dialog).toBeVisible();
    const failReveal = await scrolling;
    expect(selected()).toMatchObject({ kind: "thread", threadId: child.id });

    if (change === "another-tab" || change === "reselected") {
      await act(() => {
        useRightPanelStore.getState().openThread(ref, sibling.id);
        if (change === "reselected") useRightPanelStore.getState().openThread(ref, child.id);
      });
    } else if (change === "permission-revoked") {
      const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
      restore.defer(() => {
        allowed = true;
        appAtomRegistry.refresh(session);
      });
      allowed = false;
      await act(() => appAtomRegistry.refresh(session));
      await vi.waitFor(() =>
        expect(AsyncResult.getOrElse(appAtomRegistry.get(session), () => null)?.scopes).toEqual([]),
      );
      await expect.element(dialog).not.toBeInTheDocument();
    }
    await act(failReveal);
    await expect.element(dialog).not.toBeInTheDocument();
    expect(workspace.results).toEqual([]);
    if (change === "current") {
      await expect.element(open).toHaveFocus();
      expect(selected()).toMatchObject({ kind: "plugin-panel", contributionId });
      expect(notice).toHaveBeenCalledWith({ type: "error", title: "Unavailable" });
    } else {
      if (change === "permission-revoked") {
        expect(selected()?.kind).not.toBe("plugin-panel");
      } else {
        expect(selected()).toMatchObject({
          kind: "thread",
          threadId: change === "reselected" ? child.id : sibling.id,
        });
      }
      expect(notice).not.toHaveBeenCalledWith({ type: "error", title: "Unavailable" });
    }
  },
);

it("loads a project request whose Activity owner has not synchronized yet", async () => {
  await using _viewport = await desktopViewport();
  const parent = threadWithHistory("loading-activity-parent", 1);
  const child = withRequest({
    ...threadWithHistory("loading-activity-child", 1),
    olderSettled: true,
    sideChatOf: parent.id,
  });
  const root = { ...parent, subagents: [subagent(parent, child)] };
  using _workspace = await installWorkspace([requestResource(child)], "2");
  using _environment = installFakeEnvironment([root, child], {
    featurePlugins: [advertisedPlugin],
  });
  const router = await workspaceRouter(root);
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  const session = Option.getOrThrow(
    AsyncResult.getOrThrow(
      appAtomRegistry.get(environmentSession.transportSessionAtom(ENVIRONMENT_ID)),
    ),
  );
  const subscribe = session.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread];
  const subscribed = Promise.withResolvers<void>();
  const loaded = Promise.withResolvers<void>();
  using _detail = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.subscribeThread,
    (input: Parameters<typeof subscribe>[0]) => {
      const detail = subscribe(input);
      if (input.threadId !== child.id) return detail;
      subscribed.resolve();
      return Stream.unwrap(Effect.promise(() => loaded.promise).pipe(Effect.as(detail)));
    },
  );
  const authorized = Promise.withResolvers<void>();
  using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () => {
    authorized.resolve();
    return Effect.succeed({
      [root.id]: { title: root.title, projectId: PROJECT_ID },
      [child.id]: { title: child.title, projectId: PROJECT_ID },
    });
  });
  await act(() => openWorkspace(root));
  await subscribed.promise;
  const open = screen.getByRole("button", { name: `Open ${child.id}` });
  await expect.element(open).toBeEnabled();
  await expect.element(open).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await authorized.promise;
  await expect.element(open).toBeVisible();
  const result = _workspace.requests[0];
  loaded.resolve();
  expect(result?.status).toBe("pending");
  if (result?.status === "pending")
    await expect(result.result).resolves.toEqual({ status: "completed" });
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toHaveFocus();
  await expect.element(screen.getByText(`Approve ${child.id}`)).toBeVisible();
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it("returns to the workspace when the requested question resolves before focus reaches its owner", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("handoff-root", 1);
  const earlier = withRequest(
    { ...threadWithHistory("handoff-sibling", 1), olderSettled: true },
    "user_input",
    "Earlier question",
  );
  const sibling = withRequest(earlier, "user_input");
  using _workspace = await installWorkspace([requestResource(sibling)], "2");
  using _environment = installFakeEnvironment([root, sibling], {
    featurePlugins: [advertisedPlugin],
  });
  using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () =>
    Effect.succeed({
      [root.id]: { title: root.title, projectId: PROJECT_ID },
      [sibling.id]: { title: sibling.title, projectId: PROJECT_ID },
    }),
  );
  const router = await workspaceRouter(root);
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));
  const open = screen.getByRole("button", { name: `Open ${sibling.id}` });
  await expect.element(open).toHaveFocus();
  const opened = Promise.withResolvers<void>();
  using _store = {
    [Symbol.dispose]: useRightPanelStore.subscribe(({ byThreadKey }) => {
      const active = selectSelectedRightPanelSurface(
        byThreadKey,
        scopeThreadRef(ENVIRONMENT_ID, root.id),
      );
      if (active?.kind !== "thread" || active.threadId !== sibling.id) return;
      updateFakeThread(earlier);
      opened.resolve();
    }),
  };
  using failure = vi.spyOn(toastManager, "add").mockReturnValue("request-refused");
  await userEvent.keyboard("{Enter}");
  await opened.promise;
  await vi.waitFor(() =>
    expect(failure).toHaveBeenCalledWith({ type: "error", title: "Unavailable" }),
  );
  await expect.element(open).toHaveFocus();
  await expect.element(screen.getByText("Earlier question")).not.toBeInTheDocument();
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it("keeps own and Activity-owned requests available to a plugin without project execution evidence", async () => {
  await using _viewport = await desktopViewport();
  const rootWithRequest = withRequest(threadWithHistory("activity-request-root", 1));
  const outside = withRequest(threadWithHistory("same-project-outside-activity", 1));
  const child = withRequest({
    ...threadWithHistory("activity-child", 1),
    sideChatOf: rootWithRequest.id,
    projectId: otherProject,
  });
  const nativeChild = {
    ...threadWithHistory("native-activity-child", 1),
    providerSubagentOf: rootWithRequest.id,
  };
  const root = {
    ...rootWithRequest,
    subagents: [
      subagent(rootWithRequest, child),
      {
        ...subagent(rootWithRequest, nativeChild),
        id: NodeId.make("native-activity-child-node"),
        origin: "provider_native" as const,
      },
    ],
  };
  const mistakenOwner = { ...requestResource(root), threadId: nativeChild.id };
  using _workspace = await installWorkspace(
    [requestResource(root), requestResource(child), mistakenOwner, requestResource(outside)],
    "1",
  );
  using _environment = installFakeEnvironment([root, child, nativeChild, outside], {
    featurePlugins: [advertisedPlugin],
    extraProjects: [{ id: otherProject, title: "Other project" }],
  });
  const router = await workspaceRouter(root);
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));

  await expect.element(screen.getByRole("button", { name: `Open ${outside.id}` })).toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: `Open ${nativeChild.id}` }))
    .toBeDisabled();
  await screen.getByRole("button", { name: `Open ${child.id}` }).click();
  await expect.element(screen.getByText(`Approve ${child.id}`)).toBeVisible();
  await screen.getByRole("button", { name: "Requests", exact: true }).click();
  const openRoot = screen.getByRole("button", { name: `Open ${root.id}` });
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(openRoot).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("button", { name: `Open ${root.id}` }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText(`Approve ${root.id}`)).toBeVisible();
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toHaveFocus();
  await screen.getByRole("button", { name: "Toggle right panel" }).click();
  await expect.element(openRoot).toHaveFocus();
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it("keeps the workspace open for foreign, moved, deleted, and denied requests", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("request-refusals", 1);
  const foreign = withRequest({
    ...threadWithHistory("foreign-request", 1),
    projectId: otherProject,
  });
  const moved = withRequest(threadWithHistory("moved-request", 1));
  const deleted = withRequest(threadWithHistory("deleted-request", 1));
  const denied = withRequest(threadWithHistory("denied-request", 1));
  const targets = [foreign, moved, deleted, denied];
  using _workspace = await installWorkspace(
    [
      ...targets.map(requestResource),
      {
        ...requestResource(foreign),
        environmentId: "other-environment",
        threadId: "remote-request",
      },
    ],
    "2",
  );
  using _environment = installFakeEnvironment([root, ...targets], {
    featurePlugins: [advertisedPlugin],
    extraProjects: [{ id: otherProject, title: "Other project" }],
  });
  const reads = new Map<ThreadId, number>();
  using _membership = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
    ({ threadIds: [, target] }: { threadIds: ReadonlyArray<ThreadId> }) => {
      if (target === undefined) return Effect.succeed({});
      const count = (reads.get(target) ?? 0) + 1;
      reads.set(target, count);
      if (target === denied.id && count === 2)
        return Effect.fail({ _tag: "PermissionDenied" } as const);
      const targetProject =
        target === foreign.id || (target === moved.id && count === 2) ? otherProject : PROJECT_ID;
      return Effect.succeed({
        [root.id]: { title: root.title, projectId: PROJECT_ID },
        ...(target === deleted.id && count === 2
          ? {}
          : { [target]: { title: target, projectId: targetProject } }),
      });
    },
  );
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));
  using failures = vi.spyOn(toastManager, "add").mockReturnValue("request-refused");

  await expect.element(screen.getByRole("button", { name: "Open remote-request" })).toBeDisabled();
  for (const [index, target] of targets.entries()) {
    const open = screen.getByRole("button", { name: `Open ${target.id}` });
    await open.click();
    await vi.waitFor(() =>
      expect(failures.mock.calls.filter(([toast]) => toast.title === "Unavailable")).toHaveLength(
        index + 1,
      ),
    );
    await expect.element(open).toBeVisible();
    const result = _workspace.requests[index];
    expect(result?.status).toBe("pending");
    if (result?.status === "pending")
      await expect(result.result).resolves.toMatchObject({ status: "refused" });
    expect(document.querySelector(`[data-side-chat-pane="${target.id}"]`)).toBeNull();
  }
  expect(reads.get(foreign.id)).toBe(1);
});

describe("closing the tab a request opened", () => {
  const panelRef = (root: FakeThread) => scopeThreadRef(ENVIRONMENT_ID, root.id);
  const selected = (root: FakeThread) =>
    selectSelectedRightPanelSurface(useRightPanelStore.getState().byThreadKey, panelRef(root));

  async function openRequestBesideFile(name: string) {
    await using stack = new AsyncDisposableStack();
    const root = threadWithHistory(`${name}-root`, 1);
    const sibling = withRequest(threadWithHistory(`${name}-sibling`, 1), "user_input");
    stack.use(await installWorkspace([requestResource(sibling)], "2"));
    stack.use(
      installFakeEnvironment([root, sibling], {
        featurePlugins: [advertisedPlugin],
      }),
    );
    stack.use(
      answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () =>
        Effect.succeed({
          [root.id]: { title: root.title, projectId: PROJECT_ID },
          [sibling.id]: { title: sibling.title, projectId: PROJECT_ID },
        }),
      ),
    );
    const router = await workspaceRouter(root);
    stack.defer(startWorkspaceFocus(router));
    const screen = stack.use(await renderAppRoot(router));
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() => {
      openWorkspace(root);
      useRightPanelStore.getState().openFile(panelRef(root), "src/math.ts", 1);
    });
    await expect.element(screen.getByRole("button", { name: "math.ts" })).toBeVisible();
    await screen.getByRole("button", { name: "Requests", exact: true }).click();
    const open = screen.getByRole("button", { name: `Open ${sibling.id}` });
    await expect.element(open).toHaveFocus();
    const owned = stack.move();
    return {
      root,
      sibling,
      screen,
      open,
      [Symbol.asyncDispose]: () => owned.disposeAsync(),
    };
  }

  it("returns to the panel that asked for the request, with the keyboard, despite a file tab beside it", async () => {
    await using _viewport = await desktopViewport();
    await using scenario = await openRequestBesideFile("close-origin");
    const { root, sibling, screen, open } = scenario;

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(selected(root)).toMatchObject({ kind: "thread" }));
    const close = screen.getByRole("button", { name: `Close ${sibling.title}` });
    await expect.element(close).toBeVisible();
    (close.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(selected(root)).toMatchObject({ kind: "plugin-panel" }));
    await expect.element(open).toHaveFocus();
    expect(
      useRightPanelStore
        .getState()
        .byThreadKey[scopedThreadKey(panelRef(root))]?.surfaces.map((surface) => surface.kind),
    ).toEqual(["plugin-panel", "file"]);
    expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
  });

  it("leaves the adjacent tab alone after the user chose another tab", async () => {
    await using _viewport = await desktopViewport();
    await using scenario = await openRequestBesideFile("close-after-choice");
    const { root, sibling, screen } = scenario;

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(selected(root)).toMatchObject({ kind: "thread" }));
    await screen.getByRole("button", { name: "math.ts" }).click();
    await vi.waitFor(() => expect(selected(root)).toMatchObject({ kind: "file" }));
    await screen.getByRole("button", { name: sibling.title, exact: true }).click();
    await vi.waitFor(() => expect(selected(root)).toMatchObject({ kind: "thread" }));
    await screen.getByRole("button", { name: `Close ${sibling.title}` }).click();

    await vi.waitFor(() => expect(selected(root)).toMatchObject({ kind: "file" }));
  });

  it("leaves the adjacent tab alone when the originating panel is gone", async () => {
    await using _viewport = await desktopViewport();
    await using scenario = await openRequestBesideFile("close-origin-gone");
    const { root, sibling, screen } = scenario;

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(selected(root)).toMatchObject({ kind: "thread" }));
    await screen.getByRole("button", { name: "Close Requests" }).click();
    await vi.waitFor(() => expect(selected(root)).toMatchObject({ kind: "thread" }));
    await screen.getByRole("button", { name: `Close ${sibling.title}` }).click();

    await vi.waitFor(() => expect(selected(root)).toMatchObject({ kind: "file" }));
  });

  it("closes an ordinary tab into its neighbour", async () => {
    await using _viewport = await desktopViewport();
    await using scenario = await openRequestBesideFile("close-ordinary");
    const { root, screen } = scenario;

    await act(() => useRightPanelStore.getState().openFile(panelRef(root), "src/other.ts", 1));
    await vi.waitFor(() => expect(selected(root)).toMatchObject({ id: "file:src/other.ts" }));
    await screen.getByRole("button", { name: "Close other.ts" }).click();

    await vi.waitFor(() => expect(selected(root)).toMatchObject({ id: "file:src/math.ts" }));
  });
});

it.each(["resolved", "unregistered", "disconnected"] as const)(
  "preserves the source conversation after %s during the final host read",
  async (change) => {
    await using _viewport = await desktopViewport();
    const root = threadWithHistory(`request-lifetime-${change}`, 1);
    const target = withRequest(threadWithHistory(`request-owner-${change}`, 1));
    using workspace = await installWorkspace([requestResource(target)], "2");
    using _environment = installFakeEnvironment([root, target], {
      featurePlugins: [advertisedPlugin],
    });
    await using connections = new AsyncDisposableStack();
    const confirming = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const rows = {
      [root.id]: { title: root.title, projectId: PROJECT_ID },
      [target.id]: { title: target.title, projectId: PROJECT_ID },
    };
    let reads = 0;
    using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () => {
      if (++reads === 1) return Effect.succeed(rows);
      confirming.resolve();
      return Effect.promise(() => reply.promise).pipe(
        Effect.as(rows),
        Effect.onInterrupt(() => Effect.sync(() => cancelled.resolve())),
      );
    });
    const router = await workspaceRouter(root);
    await using screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() => openWorkspace(root));
    using failure = vi.spyOn(toastManager, "add").mockReturnValue("request-refused");

    await screen.getByRole("button", { name: `Open ${target.id}` }).click();
    await confirming.promise;
    if (change !== "resolved") {
      await act(() => {
        if (change === "unregistered") {
          workspace.registry.markUnavailable(pluginId, new Error("Disabled in host"));
        } else {
          connections.use(disconnectEnvironment());
        }
      });
      await cancelled.promise;
      reply.resolve();
    } else {
      const request = target.runtimeRequests![0]!;
      updateFakeThread({
        ...target,
        runtimeRequests: [{ ...request, status: "resolved", resolvedAt: request.createdAt }],
      });
      const detail = environmentThreadDetails.stateAtom(scopeThreadRef(ENVIRONMENT_ID, target.id));
      await vi.waitFor(() => {
        const state = appAtomRegistry.get(detail);
        expect(state.status).toBe("live");
        expect(Option.getOrNull(state.data)?.runtimeRequests[0]?.status).toBe("resolved");
      });
      reply.resolve();
      await vi.waitFor(() =>
        expect(failure).toHaveBeenCalledWith({ type: "error", title: "Unavailable" }),
      );
    }
    expect(document.querySelector(`[data-side-chat-pane="${target.id}"]`)).toBeNull();
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${root.id}`);
    expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
  },
);
