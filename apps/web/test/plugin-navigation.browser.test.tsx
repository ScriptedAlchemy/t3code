import { createMemoryHistory } from "@tanstack/react-router";
import {
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { PluginOperationInput } from "@t3tools/contracts/plugins";
import type { ProjectReadFileInput } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import { useState, useSyncExternalStore } from "react";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type {
  PluginPageProps,
  PluginSearchRequest,
  SidebarCollectionInput,
  UiCommandInvocation,
  WorkspacePanelProps,
} from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import { openCommandPalette } from "~/commandPaletteBus";
import "~/components/ChatView";
import { installUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { isMacPlatform } from "~/lib/utils";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useRightPanelStore } from "~/rightPanelStore";
import { registerCommands } from "~/shortcuts/dispatcher";
import { environmentProjects } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { getRouter } from "~/router";
import { environmentThreadDetails, environmentThreadShells } from "~/state/threads";
import { closeThreadPopout, openThreadPopout } from "~/threadPopoutStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  publishFakeThread,
  publishFeaturePlugins,
  threadWithHistory,
  type FakeThread,
} from "./fakeEnvironment";
import { act, render, stubGlobal } from "./render";
import { FILE_LINK_REVEAL_ATTRIBUTE } from "~/components/files/fileSurfaceChrome";
import { pressKeys } from "./browserActions";
import { within } from "@testing-library/dom";

function pending(id: string): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(id),
    nodeId: NodeId.make("node-" + id),
    kind: "command",
    status: "pending",
    providerTurnId: null,
    nativeRequestRef: null,
    responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
    createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
    resolvedAt: null,
  };
}

const overview = {
  kind: "navigation.page",
  title: "Project overview",
  localId: "overview",
  order: 0,
} as const;
const squad = { kind: "workspace.panel", localId: "squad", title: "Squad", order: 0 } as const;
const source = { kind: "search.source", localId: "search", order: 1 } as const;
const release = {
  format: 1,
  pluginId: "example/navigation",
  releaseId: "v1",
  ...uiHostCompatibility,
  contributions: [overview, source, squad],
  artifacts: { web: { entry: "/plugin/mf-manifest.json", expose: "./ui" } },
} as const;
const pageId = release.pluginId + "/" + overview.localId;
const quietProject = { id: ProjectId.make("quiet-project"), title: "Quiet project" };
const declaration = { localId: "search", scope: "thread", access: "read", version: "1" } as const;
const read = defineFeatureOperation({
  ...declaration,
  input: Schema.Struct({ query: Schema.String }),
  output: Schema.Struct({ key: Schema.String }),
  error: Schema.String,
});
const plugin = {
  pluginId: release.pluginId,
  releaseId: release.releaseId,
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  generation: "active",
  available: true,
  operations: [declaration],
};

function linkedAgent(parent: FakeThread, child: FakeThread): OrchestrationV2Subagent {
  const run = parent.runs[0]!;
  return {
    id: NodeId.make(child.id),
    threadId: parent.id,
    runId: run.id,
    parentNodeId: NodeId.make(parent.id),
    origin: "provider_native",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: child.id,
    nativeTaskRef: null,
    prompt: "Review the draft",
    title: child.title,
    model: null,
    status: "waiting",
    result: null,
    startedAt: run.requestedAt,
    completedAt: null,
    updatedAt: run.requestedAt,
  };
}

it("opens the root approval from a grandchild in a project page and workspace panel", async () => {
  await page.viewport(1360, 900);
  const request = {
    ...pending("root-approval"),
    responseCapability: { type: "not_resumable", reason: "Process ended" } as const,
  };
  const root = { ...threadWithHistory("root-approval-owner", 1), runtimeRequests: [request] };
  const child = { ...threadWithHistory("review-child", 1), providerSubagentOf: root.id };
  const grandchild = {
    ...threadWithHistory("review-grandchild", 1),
    providerSubagentOf: child.id,
    runtimeRequests: [request],
  };
  using _environment = installFakeEnvironment(
    [
      { ...root, subagents: [linkedAgent(root, child)] },
      { ...child, subagents: [linkedAgent(child, grandchild)] },
      grandchild,
    ],
    { featurePlugins: [plugin] },
  );
  using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () =>
    Effect.succeed({ [root.id]: { projectId: PROJECT_ID, title: root.title } }),
  );
  const destination = {
    kind: "runtime-request",
    environmentId: ENVIRONMENT_ID,
    threadId: root.id,
    requestId: request.id,
  } as const;
  const navigationRelease = { ...release, contributions: [overview, squad] } as const;
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release: navigationRelease }],
  });
  const panelResult = rs.fn();
  const pageResult = rs.fn();
  function Squad({ actions, activity }: WorkspacePanelProps) {
    const actors = useSyncExternalStore(activity.subscribe, activity.getSnapshot).actors;
    const nested = actors.find((actor) => actor.sourceThreadId === grandchild.id);
    return (
      <>
        <button
          type="button"
          disabled={!nested || !actions.canOpenResource?.(destination)}
          onClick={() => {
            const result = actions.openResource(destination);
            if (result.status === "pending") void result.result.then(panelResult);
          }}
        >
          Review grandchild approval from workspace
        </button>
        <button
          type="button"
          onClick={() => panelResult(actions.openResource({ ...destination, threadId: "outside" }))}
        >
          Review out-of-scope request
        </button>
      </>
    );
  }
  function Overview({ actions }: PluginPageProps) {
    return (
      <button
        type="button"
        disabled={!actions}
        onClick={() => void actions?.openRuntimeRequest(destination).then(pageResult)}
      >
        Review grandchild approval from project
      </button>
    );
  }
  registry.register(navigationRelease, {
    uiPlugin: {
      ...navigationRelease,
      target: "web",
      contributions: [
        { ...overview, Component: Overview },
        { ...squad, Component: Squad },
      ],
    },
  });
  using _composition = { [Symbol.dispose]: installUiComposition(registry) };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const projectRoute = `/extensions/${pageId}?environmentId=${ENVIRONMENT_ID}&projectId=${PROJECT_ID}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [projectRoute] }));
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    container: Object.assign(document.createElement("div"), { id: "root" }),
    // AppRoot owns the application router.
    router: false,
  });
  const projectOpen = screen.getByRole("button", {
    name: "Review grandchild approval from project",
  });
  await expect.element(projectOpen).toBeEnabled();
  await act(() =>
    within(screen.container)
      .getByRole("button", {
        name: "Review grandchild approval from project",
      })
      .focus(),
  );
  await pressKeys("{Enter}");
  await rs.waitFor(() =>
    expect(pageResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" }),
  );
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${root.id}`);
  const approval = screen.getByRole("group", { name: "Command approval" });
  await expect.element(approval).toBeFocused();
  await expect.element(approval.getByText(/Provider process is gone/)).toBeVisible();

  const rootRef = { environmentId: ENVIRONMENT_ID, threadId: root.id };
  const panelId = release.pluginId + "/" + squad.localId;
  await act(() => useRightPanelStore.getState().openPluginPanel(rootRef, panelId, squad.title));
  await screen.getByRole("button", { name: "Review out-of-scope request" }).click();
  expect(panelResult).toHaveBeenCalledExactlyOnceWith({
    status: "refused",
    reason: "scope-mismatch",
  });
  panelResult.mockClear();
  const panelOpen = screen.getByRole("button", {
    name: "Review grandchild approval from workspace",
  });
  await expect.element(panelOpen).toBeEnabled();
  await act(() =>
    within(screen.container)
      .getByRole("button", {
        name: "Review grandchild approval from workspace",
      })
      .focus(),
  );
  await pressKeys("{Enter}");
  await rs.waitFor(() =>
    expect(panelResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" }),
  );
  await expect.element(approval).toBeFocused();
  await act(() => router.history.back());
  await expect.element(projectOpen).toBeEnabled();
  expect(router.history.location.href).toBe(projectRoute);
  expect(dispatchedCommands().some((command) => command.type === "runtime-request.respond")).toBe(
    false,
  );
});

async function openResult(scenario: string) {
  await using stack = new AsyncDisposableStack();
  await page.viewport(1360, 900);
  const request = pending("wanted");
  const parent = { ...threadWithHistory(scenario + "-origin", 1), runtimeRequests: [request] };
  const owner = {
    ...threadWithHistory(scenario + "-owner", 1),
    runtimeRequests: [pending("earlier"), request],
  };
  stack.use(
    installFakeEnvironment([parent, owner], {
      featurePlugins: [plugin],
      extraProjects: [quietProject],
    }),
  );
  const resultKey = "decision:7:p:cmVhZC50cw";
  const calls: PluginOperationInput[] = [];
  stack.use(
    answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
      calls.push(input);
      return Effect.succeed({ requestId: input.requestId, value: { key: resultKey } });
    }),
  );
  const members = [parent, owner];
  stack.use(
    answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
      ({ threadIds }: { threadIds: ThreadId[] }) =>
        Effect.succeed(
          Object.fromEntries(
            members
              .filter((t) => threadIds.includes(t.id))
              .map((t) => [t.id, { title: t.title, projectId: PROJECT_ID }]),
          ),
        ),
    ),
  );
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  const presented = rs.fn<(props: PluginPageProps, client: FeatureClient) => void>();
  const panelled = rs.fn<(props: WorkspacePanelProps) => void>();
  function Overview(props: PluginPageProps) {
    const client = useFeatureClient();
    const [selected, setSelected] = useState(false);
    presented(props, client);
    return (
      <>
        <h1>{props.resultKey}</h1>
        <button type="button" aria-pressed={selected} onClick={() => setSelected(true)}>
          Select location
        </button>
      </>
    );
  }
  const search = async ({ invoke, query }: PluginSearchRequest) => {
    const result = await invoke(read, { query });
    return {
      results: result.ok
        ? [
            {
              id: "hit",
              title: "Review invoice",
              destination: { pageId, resultKey: result.value.key },
            },
          ]
        : [],
    };
  };
  registry.register(release, {
    uiPlugin: {
      ...release,
      target: "web",
      contributions: [
        { ...overview, Component: Overview },
        { ...source, search },
        {
          ...squad,
          Component: (props: WorkspacePanelProps) => {
            panelled(props);
            return <h2>Squad map</h2>;
          },
        },
      ],
    },
  });
  stack.defer(installUiComposition(registry));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  stack.defer(startWorkspaceFocus(router));
  await router.load();
  const screen = stack.use(
    await render(<AppRoot router={router} />, {
      container: Object.assign(document.createElement("div"), { id: "root" }),
      // AppRoot owns the application router.
      router: false,
    }),
  );
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
  openCommandPalette({ query: "invoice" });
  await page.getByRole("option", { name: /Review invoice/ }).click();
  const heading = screen.getByRole("heading", { name: resultKey });
  await expect.element(heading).toBeVisible();
  const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: parent.id };
  expect(calls).toEqual([expect.objectContaining({ scope, input: { query: "invoice" } })]);
  expect(presented.mock.lastCall?.[0].scope).toEqual(scope);
  const destination = {
    kind: "runtime-request",
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    threadId: owner.id,
    requestId: request.id,
  } as const;
  const path = router.history.location.href;
  const selection = screen.getByRole("button", { name: "Select location" });
  return {
    app: stack.move(),
    screen,
    heading,
    selection,
    path,
    router,
    presented,
    panelled,
    owner,
    scope,
    destination,
  };
}

it("revokes a page and retained client at the same URL when the effective checkout changes", async () => {
  const { app, selection, path, router, presented, scope, destination } =
    await openResult("checkout");
  await using _app = app;
  const [original, client] = presented.mock.lastCall!;
  await selection.click();
  const project = environmentProjects.projectAtom(scope);
  const originalProject = appAtomRegistry.get(project)!;
  expect(client.availability(plugin, read, scope).available).toBe(true);
  await act(() =>
    appAtomRegistry.ensureNode(project).setInitialValue({ ...originalProject, title: "Renamed" }),
  );
  await expect.element(selection).toHaveAttribute("aria-pressed", "true");
  expect(presented.mock.lastCall![1]).toBe(client);
  await act(() =>
    appAtomRegistry
      .ensureNode(project)
      .setInitialValue({ ...originalProject, workspaceRoot: "/workspace/replaced" }),
  );
  await expect.element(selection).toHaveAttribute("aria-pressed", "false");
  expect(router.history.location.href).toBe(path);
  expect(presented.mock.lastCall![0].pageInstance).toBe(original.pageInstance);
  expect(client.availability(plugin, read, scope)).toEqual({
    available: false,
    code: "unavailable",
  });
  expect(presented.mock.lastCall![1].availability(plugin, read, scope).available).toBe(true);
  await expect(original.openPluginView(pageId)).resolves.toBe(false);
  await expect(original.actions!.openRuntimeRequest(destination)).resolves.toMatchObject({
    status: "refused",
  });
  const detail = environmentThreadDetails.stateAtom(scope);
  const shell = environmentThreadShells.threadShellAtom(scope);
  const state = appAtomRegistry.get(detail);
  const projection = Option.getOrThrow(state.data);
  const previousShell = appAtomRegistry.get(shell)!;
  const rootClient = presented.mock.lastCall![1];
  const worktreePath = "/workspace/linked";
  await act(() => {
    appAtomRegistry.ensureNode(detail).setInitialValue({
      ...state,
      data: Option.some({ ...projection, thread: { ...projection.thread, worktreePath } }),
    });
    appAtomRegistry.ensureNode(shell).setInitialValue({
      ...previousShell,
      worktreePath,
      source: { ...previousShell.source, worktreePath },
    });
  });
  await expect.element(selection).toBeVisible();
  expect(rootClient.availability(plugin, read, scope).available).toBe(false);
  const worktreeClient = presented.mock.lastCall![1];
  await selection.click();
  await act(() => appAtomRegistry.ensureNode(project).setInitialValue(originalProject));
  await expect.element(selection).toHaveAttribute("aria-pressed", "true");
  expect(presented.mock.lastCall![1]).toBe(worktreeClient);
  expect(worktreeClient.availability(plugin, read, scope).available).toBe(true);
  await act(() => {
    appAtomRegistry.ensureNode(detail).setInitialValue(state);
    appAtomRegistry.ensureNode(shell).setInitialValue(previousShell);
  });
  expect(worktreeClient.availability(plugin, read, scope).available).toBe(false);
});

it("checks the cited line and revision, then returns focus to the invoking selection", async () => {
  const { app, selection, scope, path, router, presented } = await openResult("source");
  await using _app = app;
  const projection = Option.getOrThrow(
    appAtomRegistry.get(environmentThreadDetails.stateAtom(scope)).data,
  );
  const checkoutDigest = "a".repeat(64);
  const sha256 = "b".repeat(64);
  const location = {
    ...scope,
    kind: "workspace",
    path: "src/sample.txt",
    checkoutDigest,
    sha256,
    line: 2,
  } as const;
  const reads: ProjectReadFileInput[] = [];
  using _projection = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
    ({ threadId }: { threadId: ThreadId }) =>
      threadId === scope.threadId ? Effect.succeed(projection) : Effect.die("Wrong owner"),
  );
  using _file = answerRpc(WS_METHODS.projectsReadFile, (input: ProjectReadFileInput) => {
    reads.push(input);
    const contents = "first\nsecond";
    return Effect.succeed({
      relativePath: location.path,
      contents,
      byteLength: contents.length,
      truncated: false,
      sourceIdentity: { checkoutDigest, sha256 },
    });
  });
  await selection.click();
  const invoker = within(document.body).getByRole("button", { name: "Select location" });
  const open = presented.mock.lastCall![0].actions!.openSource!;
  await expect(open({ ...location, sha256: "c".repeat(64) })).resolves.toEqual({
    status: "refused",
    reason: "source-changed",
  });
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  await expect(open(location)).resolves.toEqual({ status: "completed" });
  const dialog = page.getByRole("dialog", { name: /Read-only.*src\/sample\.txt:2/ });
  await expect.element(dialog).toBeVisible();
  const row = within(document.body)
    .getByRole("dialog", { name: /Read-only.*src\/sample\.txt:2/ })
    .querySelector("diffs-container")
    ?.shadowRoot?.querySelector(`[data-line="2"][${FILE_LINK_REVEAL_ATTRIBUTE}]`);
  expect(row?.textContent).toContain("second");
  expect(reads).toEqual(
    Array.from({ length: 2 }, () => ({
      cwd: "/workspace/render",
      relativePath: location.path,
      includeSourceIdentity: true,
    })),
  );
  await pressKeys("{Escape}");
  await expect.element(dialog).not.toBeAttached();
  expect(document.activeElement).toBe(invoker);
  expect(router.history.location.href).toBe(path);
  await expect.element(selection).toHaveAttribute("aria-pressed", "true");
});

it("returns to the project without focusing another approval if the selected one resolves", async () => {
  const { app, heading, path, router, presented, destination, owner } =
    await openResult("resolved");
  await using _app = app;
  const focused: string[] = [];
  const recordFocus = (event: FocusEvent) => {
    if (!(event.target instanceof HTMLElement)) return;
    const id = event.target
      .closest("[data-runtime-request-id]")
      ?.getAttribute("data-runtime-request-id");
    if (id) focused.push(id);
  };
  document.addEventListener("focusin", recordFocus);
  app.defer(() => document.removeEventListener("focusin", recordFocus));
  let reachedOwner = false;
  app.defer(
    router.subscribe("onBeforeLoad", ({ toLocation }) => {
      if (toLocation.pathname !== `/${ENVIRONMENT_ID}/${owner.id}`) return;
      reachedOwner = true;
      publishFakeThread({
        ...owner,
        runtimeRequests: owner.runtimeRequests.map((request) =>
          request.id === destination.requestId ? { ...request, status: "resolved" } : request,
        ),
      });
    }),
  );
  const open = presented.mock.lastCall![0].actions!.openRuntimeRequest;
  await expect(open(destination)).resolves.toEqual({ status: "refused", reason: "unavailable" });
  expect(reachedOwner).toBe(true);
  await expect.element(heading).toBeVisible();
  expect(router.history.location.href).toBe(path);
  expect(focused).toEqual([]);
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it("focuses only the exact owner across windows and returns to the same search result", async () => {
  const { app, heading, path, router, presented, destination } = await openResult("approval");
  await using _app = app;
  const open = presented.mock.lastCall![0].actions!.openRuntimeRequest;
  await expect(open(destination)).resolves.toEqual({ status: "completed" });
  expect(document.activeElement?.getAttribute("data-runtime-request-id")).toBe(
    destination.requestId,
  );
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${destination.threadId}`);
  await act(() => router.history.back());
  await expect.element(heading).toBeVisible();
  expect(router.history.location.href).toBe(path);
  await expect(open(destination)).resolves.toEqual({ status: "refused", reason: "inactive" });
  const frame = document.createElement("iframe");
  document.body.appendChild(frame);
  const target = { environmentId: ENVIRONMENT_ID, threadId: destination.threadId };
  using _frame = {
    [Symbol.dispose]: () => {
      closeThreadPopout(target);
      frame.remove();
    },
  };
  using _window = rs.spyOn(window, "open").mockReturnValue(frame.contentWindow);
  await act(() => openThreadPopout(target, () => import("~/components/threadPopoutChat")));
  const current = presented.mock.lastCall![0].actions!.openRuntimeRequest;
  {
    const revealed = Promise.withResolvers<void>();
    using _bridge = stubGlobal("desktopBridge", { revealThreadPopout: revealed.resolve });
    const replaced = current(destination);
    await revealed.promise;
    await expect(current({ ...destination, requestId: "gone" })).resolves.toEqual({
      status: "refused",
      reason: "unavailable",
    });
    await expect(replaced).resolves.toEqual({ status: "refused", reason: "inactive" });
    expect(frame.contentDocument?.activeElement?.closest("[data-runtime-request-id]")).toBeNull();
  }
  await expect(current(destination)).resolves.toEqual({ status: "completed", returnFocus: false });
  expect(frame.contentDocument?.activeElement?.getAttribute("data-runtime-request-id")).toBe(
    destination.requestId,
  );
  expect(router.history.location.href).toBe(path);
  expect(dispatchedCommands().some((command) => command.type === "runtime-request.respond")).toBe(
    false,
  );
  await act(() => publishFeaturePlugins([]));
  await expect.element(heading).not.toBeAttached();
  await expect(current(destination)).resolves.toMatchObject({ status: "refused" });
});

it("travels to a project with no threads and returns to its originating result", async () => {
  const { app, heading, path, router, presented, scope } = await openResult("quiet");
  await using _app = app;
  const [origin, client] = presented.mock.lastCall!;
  const navigation = origin.projectNavigation!;
  expect(navigation.getSnapshot()).toContainEqual(
    expect.objectContaining({ projectId: quietProject.id }),
  );
  await expect(navigation.openProject(quietProject.id, pageId)).resolves.toEqual({
    status: "completed",
  });
  await expect.element(heading).not.toBeAttached();
  const projectScope = { environmentId: ENVIRONMENT_ID, projectId: quietProject.id };
  expect(router.state.location.search).toEqual(projectScope);
  expect(presented.mock.lastCall![0].scope).toEqual(projectScope);
  expect(presented.mock.lastCall![0].resultKey).toBeUndefined();
  expect(client.availability(plugin, read, scope).available).toBe(false);
  expect(navigation.getSnapshot()).toEqual([]);
  expect(dispatchedCommands().some((command) => command.type === "thread.create")).toBe(false);
  await act(() => router.history.back());
  await expect.element(heading).toBeVisible();
  expect(router.history.location.href).toBe(path);
});

it.for([
  { origin: "panel", change: "removes the destination" },
  { origin: "page", change: "revokes access" },
  { origin: "page", change: "leaves for a thread" },
] as const)("ends travel from a $origin when someone $change on the way", async (row) => {
  const { app, screen, router, presented, panelled, scope } = await openResult(
    row.change.replaceAll(" ", "-"),
  );
  await using _app = app;
  const thread = `/${ENVIRONMENT_ID}/${scope.threadId}`;
  if (row.origin === "panel") {
    await act(() => router.navigate({ href: thread }));
    await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
    const panelId = release.pluginId + "/" + squad.localId;
    const ref = { environmentId: ENVIRONMENT_ID, threadId: scope.threadId };
    await act(() => useRightPanelStore.getState().openPluginPanel(ref, panelId, squad.title));
    await expect.element(screen.getByRole("heading", { name: "Squad map" })).toBeVisible();
  }
  const latest = () =>
    (row.origin === "panel" ? panelled : presented).mock.lastCall?.[0].projectNavigation;
  await rs.waitFor(() => expect(latest()?.getSnapshot()).toHaveLength(2));
  const origin = router.history.location.href;
  const access = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const grant = (scopes: ReadonlyArray<AuthEnvironmentScope>) => {
    const session = AsyncResult.getOrThrow(appAtomRegistry.get(access));
    appAtomRegistry
      .ensureNode(access)
      .setInitialValue(AsyncResult.success({ ...session, scopes: [...scopes] }));
  };
  // The session outlives this test's environment.
  app.defer(() => grant(AuthStandardClientScopes));
  // The route has moved and the page is loading, but the travel has not been confirmed.
  let reached: string | undefined;
  const stop = router.subscribe("onBeforeLoad", ({ toLocation }) => {
    stop();
    reached = toLocation.pathname;
    if (row.change === "removes the destination")
      appAtomRegistry
        .ensureNode(environmentProjects.projectAtom({ ...scope, projectId: quietProject.id }))
        .setInitialValue(null);
    else if (row.change === "revokes access")
      grant(AuthStandardClientScopes.filter((held) => held !== AuthOrchestrationReadScope));
    else void router.navigate({ href: thread });
  });
  await expect(act(() => latest()!.openProject(quietProject.id, pageId))).resolves.toEqual({
    status: "refused",
    reason: "inactive",
  });
  expect(reached).toBe(`/extensions/${pageId}`);
  if (row.change === "removes the destination") expect(router.history.location.href).toBe(origin);
  else if (row.change === "revokes access")
    expect(router.history.location.pathname).not.toBe(`/extensions/${pageId}`);
  else expect(router.history.location.pathname).toBe(thread);
});

it("registers extension settings pages, palette commands and sidebar collections", async () => {
  await using stack = new AsyncDisposableStack();
  await page.viewport(1360, 900);
  const kept = threadWithHistory("kept", 1);
  const hidden = threadWithHistory("hidden", 1);
  const settingsPage = {
    kind: "settings.page",
    localId: "preferences",
    title: "Draft preferences",
    order: 0,
    fields: [
      {
        id: "strict",
        kind: "boolean",
        label: "Strict drafts",
        scopes: ["environment"],
        default: false,
      },
      { id: "limit", kind: "number", label: "Draft limit", scopes: ["environment"], default: 3 },
    ],
  } as const;
  const command = {
    kind: "command",
    localId: "check",
    title: "Check draft",
    scope: "thread",
    order: 0,
    shortcut: { code: "Digit7", shift: true, alt: false },
  } as const;
  const collection = {
    kind: "sidebar.collection",
    localId: "focus",
    order: 0,
    fields: ["visibility"],
  } as const;
  const kinds = {
    ...release,
    pluginId: "example/kinds",
    contributions: [settingsPage, command, collection],
  } as const;
  const preferencesId = `${kinds.pluginId}/${settingsPage.localId}`;
  const limitKey = JSON.stringify([preferencesId, "limit", null]);
  stack.use(
    installFakeEnvironment([kept, hidden], {
      featurePlugins: [{ ...plugin, pluginId: kinds.pluginId, operations: [] }],
      settings: { extensionSettings: { [limitKey]: 7 } },
    }),
  );
  const patches: unknown[] = [];
  stack.use(
    answerRpc(WS_METHODS.serverUpdateSettings, ({ patch }: { patch: ServerSettingsPatch }) => {
      patches.push(patch);
      const settings = appAtomRegistry.get(
        serverEnvironment.configValueAtom(ENVIRONMENT_ID),
      )!.settings;
      return Effect.succeed(applyServerSettingsPatch(settings, patch));
    }),
  );
  const executed = rs.fn<(invocation: UiCommandInvocation) => void>();
  const available = rs.fn(() => true);
  const presented = rs.fn<(props: PluginPageProps) => void>();
  const select = rs.fn(({ threads }: SidebarCollectionInput) => ({
    hiddenKeys: threads
      .filter((thread) => thread.threadId === hidden.id)
      .map((thread) => thread.key),
  }));
  const builtIn = rs.fn();
  const unbind = registerCommands(
    { "chat.new": builtIn },
    {
      keybindings: () => [
        {
          command: "chat.new",
          shortcut: {
            key: "7",
            modKey: true,
            shiftKey: true,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
          },
        },
      ],
    },
  );
  stack.defer(unbind);
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release: kinds }],
  });
  registry.register(kinds, {
    uiPlugin: {
      ...kinds,
      target: "web",
      contributions: [
        {
          ...settingsPage,
          Component: (props: PluginPageProps) => {
            presented(props);
            return <h1>Draft preferences page</h1>;
          },
        },
        { ...command, available, execute: executed },
        { ...collection, select },
      ],
    },
  });
  stack.defer(installUiComposition(registry));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${kept.id}`] }),
  );
  stack.defer(startWorkspaceFocus(router));
  await router.load();
  const screen = stack.use(
    await render(<AppRoot router={router} />, {
      container: Object.assign(document.createElement("div"), { id: "root" }),
      router: false,
    }),
  );
  await expect.element(screen.getByText(kept.title).first()).toBeVisible();
  await expect.element(screen.getByText(hidden.title)).not.toBeAttached();

  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await rs.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(expect.objectContaining({ type: "thread.visit" })),
  );
  const beforeTyping = [...dispatchedCommands()];
  select.mockClear();
  await pressKeys("Typing without a shortcut 7");
  await expect.element(editor).toContainText("Typing without a shortcut 7");
  expect(available).not.toHaveBeenCalled();
  expect(executed).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(dispatchedCommands()).toEqual(beforeTyping);
  expect(patches).toEqual([]);

  const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  const chord = `{${mod}>}{Shift>}7{/Shift}{/${mod}}`;
  await pressKeys(chord);
  expect(builtIn).toHaveBeenCalledOnce();
  expect(available).not.toHaveBeenCalled();
  expect(executed).not.toHaveBeenCalled();
  unbind();

  openCommandPalette({ query: "Check draft" });
  await page.getByRole("option", { name: /Check draft/ }).click();
  const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: kept.id };
  await rs.waitFor(() => expect(executed).toHaveBeenCalledTimes(1));
  expect(executed.mock.lastCall![0].scope).toEqual(scope);
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  await pressKeys(chord);
  await rs.waitFor(() => expect(executed).toHaveBeenCalledTimes(2));

  await act(() => router.navigate({ to: "/settings" }));
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("link", { name: "Draft preferences" }).click();
  await expect.element(page.getByRole("heading", { name: "Draft preferences page" })).toBeVisible();
  const settings = presented.mock.lastCall![0].settings!;
  expect(presented.mock.lastCall![0].scope).toEqual({ environmentId: ENVIRONMENT_ID });
  expect(settings.get("strict")).toEqual({ value: false, source: "default" });
  expect(settings.get("limit")).toEqual({ value: 7, source: "environment" });
  expect(settings.get("undeclared")).toBeNull();
  await expect(settings.set("strict", "yes")).resolves.toBe(false);
  await expect(settings.set("strict", true)).resolves.toBe(true);
  await expect(settings.reset("limit")).resolves.toBe(true);
  expect(patches).toEqual([
    { extensionSettings: { [JSON.stringify([preferencesId, "strict", null])]: true } },
    { extensionSettings: { [limitKey]: null } },
  ]);

  await act(() => installUiComposition(createComposerUiRegistry({ format: 1, plugins: [] })));
  await expect
    .element(page.getByRole("heading", { name: "Draft preferences page" }))
    .not.toBeAttached();
  await expect(settings.set("strict", false)).resolves.toBe(false);
  await expect.element(screen.getByText(hidden.title).first()).toBeAttached();
});

/**
 * A thread of a plugin named Board, which has a page and, when asked, a panel for the thread. Each
 * test names its own thread: an open panel is remembered for the thread and hides the details card.
 */
async function openBoardThread(stack: AsyncDisposableStack, name: string, withPanel: boolean) {
  await page.viewport(1360, 900);
  const boardPage = { ...overview, localId: "board", title: "Board" } as const;
  const boardPanel = { ...squad, localId: "panel", title: "Board" } as const;
  const boardRelease = {
    ...release,
    contributions: withPanel ? [boardPage, boardPanel] : [boardPage],
  } as const;
  const thread = threadWithHistory(name, 1);
  stack.use(
    installFakeEnvironment([thread], {
      featurePlugins: [{ ...plugin, title: "Board", operations: [] }],
    }),
  );
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release: boardRelease }],
  });
  registry.register(boardRelease, {
    uiPlugin: {
      ...boardRelease,
      target: "web",
      contributions: [
        { ...boardPage, Component: () => <p>The whole board</p> },
        ...(withPanel
          ? [{ ...boardPanel, Component: () => <p>The board beside the chat</p> }]
          : []),
      ],
    },
  });
  stack.defer(installUiComposition(registry));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const chat = `/${ENVIRONMENT_ID}/${thread.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [chat] }));
  await router.load();
  const screen = await render(<AppRoot router={router} />, {
    container: Object.assign(document.createElement("div"), { id: "root" }),
    router: false,
  });
  return { screen, router, chat };
}

it("opens a plugin's panel beside the chat from the thread details card", async () => {
  await using stack = new AsyncDisposableStack();
  const { screen: rendered, router, chat } = await openBoardThread(stack, "board-card-panel", true);
  await using screen = rendered;
  await screen.getByRole("button", { name: "Board", exact: true }).click();
  await expect.element(screen.getByText("The board beside the chat")).toBeVisible();
  expect(router.history.location.pathname).toBe(chat);
});

it("opens the page of a plugin that has no panel from the thread details card", async () => {
  await using stack = new AsyncDisposableStack();
  const { screen: rendered, router, chat } = await openBoardThread(stack, "board-card-page", false);
  await using screen = rendered;
  await screen.getByRole("button", { name: "Board", exact: true }).click();
  await expect.element(screen.getByText("The whole board")).toBeVisible();
  expect(router.history.location.pathname).not.toBe(chat);
});

it("tells a plugin's panel and its page apart in the command palette", async () => {
  await using stack = new AsyncDisposableStack();
  const { screen: rendered } = await openBoardThread(stack, "board-palette-both", true);
  await using screen = rendered;
  await act(() => openCommandPalette());
  await page.getByRole("dialog").getByRole("combobox").fill("board");
  await expect.element(page.getByText("Beside this thread")).toBeVisible();
  await page.getByText("Full page").click();
  await expect.element(screen.getByText("The whole board")).toBeVisible();
});

it("adds nothing to the only palette entry of a plugin that has no panel", async () => {
  await using stack = new AsyncDisposableStack();
  const { screen: rendered } = await openBoardThread(stack, "board-palette-page", false);
  await using _screen = rendered;
  await act(() => openCommandPalette());
  await page.getByRole("dialog").getByRole("combobox").fill("board");
  await expect.element(page.getByRole("option", { name: "Board" })).toBeVisible();
  await expect.element(page.getByText("Full page")).not.toBeAttached();
});
