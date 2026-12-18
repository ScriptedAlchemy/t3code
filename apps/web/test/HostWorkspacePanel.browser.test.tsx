import { createMemoryHistory } from "@tanstack/react-router";
import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { pendingRequestFocusAtom } from "@t3tools/client-runtime/state/thread-requests";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  authScopeResponse,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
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
  type PluginOperationInput,
  type PullRequestRevisionFileInput,
  type ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import * as Schema from "effect/Schema";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type {
  PluginPageProps,
  PluginProjectNavigation,
  WorkspaceActionResult,
  WorkspaceSourceLocation,
  WorkspaceSourceResult,
  WorkspacePanelProps,
  WorkspaceResource,
} from "@t3tools/plugin-api/ui";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import { environmentCatalog } from "~/connection/catalog";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { pluginPageLink } from "~/components/plugins/pluginPageNavigation";
import { toastManager } from "~/components/ui/toast";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { getUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { selectSelectedRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession, readEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { readProject } from "~/state/entities";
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
  updateFakeProject,
  type FakeThread,
} from "./fakeEnvironment";
import { act, fakeTimers, render } from "./render";
import { COMPOSER_TYPING_IDLE_MS } from "~/components/chat/composerTypingGuard";
import { OPERATOR_ACTIVITY_IDLE_MS } from "~/components/plugins/operatorActivity";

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
  resources: ReadonlyArray<WorkspaceResource | WorkspaceSourceLocation>,
  evidenceVersion: "1" | "2",
  retainPresence?: (read: () => WorkspacePanelProps["operatorPresence"]) => void,
) {
  const results: WorkspaceSourceResult[] = [];
  const requests: ReturnType<WorkspacePanelProps["actions"]["openResource"]>[] = [];
  function Panel(props: WorkspacePanelProps) {
    const { actions, operatorPresence, operatorActivity } = props;
    useLayoutEffect(() => {
      retainPresence?.(() => props.operatorPresence);
    }, [props]);
    return (
      <>
        {resources.map((resource) => (
          <button
            key={`${resource.environmentId}:${resource.threadId}:${resource.kind}`}
            type="button"
            data-presence={operatorPresence}
            data-activity={operatorActivity && JSON.stringify(operatorActivity)}
            disabled={
              resource.kind === "workspace" || resource.kind === "review"
                ? !actions.openSource
                : actions.canOpenResource?.(resource) === false
            }
            onClick={() => {
              if (resource.kind === "workspace" || resource.kind === "review") {
                void actions.openSource?.(resource).then((outcome) => results.push(outcome));
                return;
              }
              const result = actions.openResource(resource);
              if (resource.kind === "runtime-request") requests.push(result);
              if (result.status === "pending")
                void result.result.then((outcome) => {
                  results.push(outcome);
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
  const workspace = await initializeFederatedFeaturePlugins(
    undefined,
    {
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            ...feature,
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
        contributions: [{ localId: "requests", kind: "workspace.panel", Component: Panel }],
      },
    }),
  );
  return { ...workspace, results, requests, [Symbol.dispose]: workspace.dispose };
}

function openWorkspace(root: FakeThread) {
  useRightPanelStore
    .getState()
    .openPluginPanel(scopeThreadRef(ENVIRONMENT_ID, root.id), contributionId, "Requests");
}

async function installProjectTravel(releaseId = "v1", followActiveThread = false) {
  const pageId = `${pluginId}/project`;
  const latest = new Map<string, PluginProjectNavigation>();
  const panels = new Map<string, WorkspacePanelProps>();
  const results: WorkspaceActionResult[] = [];
  const noProjects: ReturnType<PluginProjectNavigation["getSnapshot"]> = [];
  const unavailable = () => noProjects;
  const noSubscription = () => () => {};
  function Travel({
    navigation,
    projectId,
  }: {
    navigation: PluginProjectNavigation | undefined;
    projectId: string | undefined;
  }) {
    const projects = useSyncExternalStore(
      navigation?.subscribe ?? noSubscription,
      navigation?.getSnapshot ?? unavailable,
    );
    useLayoutEffect(() => {
      if (navigation && projectId) latest.set(projectId, navigation);
    }, [navigation, projectId]);
    return (
      <section aria-label={`Project travel ${projectId}`}>
        {projects.map((project) => (
          <button
            key={project.projectId}
            type="button"
            onClick={() =>
              void navigation
                ?.openProject(project.projectId, pageId)
                .then((result) => results.push(result))
            }
          >{`Visit ${project.projectId}`}</button>
        ))}
      </section>
    );
  }
  function Panel(props: WorkspacePanelProps) {
    useLayoutEffect(() => {
      panels.set(props.scope.projectId, props);
    }, [props]);
    return (
      <>
        {props.followFile && <span>{props.followFile}</span>}
        <Travel navigation={props.projectNavigation} projectId={props.scope.projectId} />
      </>
    );
  }
  let currentPage: { client: ReturnType<typeof useFeatureClient>; instance: object | undefined };
  function ProjectPage(props: PluginPageProps) {
    const client = useFeatureClient();
    useLayoutEffect(() => {
      currentPage = { client, instance: props.pageInstance };
    }, [client, props.pageInstance]);
    const [selected, setSelected] = useState(false);
    return (
      <>
        <Travel navigation={props.projectNavigation} projectId={props.scope.projectId} />
        <button type="button" aria-pressed={selected} onClick={() => setSelected(true)}>
          Select result
        </button>
      </>
    );
  }
  const page = { localId: "project", kind: "navigation.page", title: "Project", order: 0 } as const;
  const installation = await initializeFederatedFeaturePlugins(
    undefined,
    {
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            ...feature,
            releaseId,
            contributions: [...feature.contributions, page],
            projectWorkers: [{ localId: "reader", version: 1, evidence: { version: "2" } }],
          },
        },
      ],
    },
    async (release) => ({
      uiPlugin: {
        ...release,
        target: "web",
        contributions: [
          { localId: "requests", kind: "workspace.panel", Component: Panel, followActiveThread },
          { ...page, Component: ProjectPage },
        ],
      },
    }),
  );
  return {
    ...installation,
    latest,
    get currentPage() {
      return currentPage;
    },
    panels,
    results,
    pageId,
    [Symbol.dispose]: installation.dispose,
  };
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

it("carries an opted-in panel to the visible thread and revokes its previous actions", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("follow-origin", 1);
  const next = { ...threadWithHistory("follow-next", 1), projectId: otherProject };
  using workspace = await installProjectTravel("v1", true);
  using _environment = installFakeEnvironment([root, next], {
    featurePlugins: [advertisedPlugin],
    extraProjects: [{ id: otherProject, title: "Other", workspaceRoot: "/workspace/other" }],
  });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  const visit = (thread: FakeThread) =>
    act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
      }),
    );
  const directory = (projectId: string) =>
    screen.getByRole("region", { name: `Project travel ${projectId}` });
  await expect.element(screen.getByText("follow-origin: question 0")).toBeVisible();
  await act(() => openWorkspace(root));
  await expect.element(directory(PROJECT_ID)).toBeVisible();
  const departed = workspace.latest.get(PROJECT_ID)!;
  const panels = useRightPanelStore.getState();
  const destination = scopeThreadRef(ENVIRONMENT_ID, next.id);
  await act(() => panels.openFile(destination, "src/active.ts"));
  await visit(next);
  await expect.element(directory(otherProject)).toBeVisible();
  await expect.element(screen.getByText("src/active.ts", { exact: true })).toBeVisible();
  const beforeMove = workspace.panels.get(otherProject)!;
  const beforeMovePanel = directory(otherProject).element();
  expect(beforeMove.followSession).toBeDefined();
  await act(() =>
    updateFakeThread({ ...next, worktreePath: "/workspace/follow-linked" }, { shell: true }),
  );
  await vi.waitFor(() => expect(directory(otherProject).element()).not.toBe(beforeMovePanel));
  expect(
    screen.getByRole("region", { name: `Project travel ${otherProject}` }).elements(),
  ).toHaveLength(1);
  expect(workspace.panels.get(otherProject)?.followSession).toBe(beforeMove.followSession);
  expect(beforeMove.projectNavigation?.getSnapshot()).toEqual([]);
  expect(await beforeMove.projectNavigation?.openProject(PROJECT_ID, workspace.pageId)).toEqual({
    status: "refused",
    reason: "inactive",
  });
  expect(workspace.panels.get(otherProject)?.followFile).toBeUndefined();
  expect(departed.getSnapshot()).toEqual([]);
  expect(await departed.openProject(otherProject, workspace.pageId)).toEqual({
    status: "refused",
    reason: "inactive",
  });
  await visit(root);
  await expect.element(directory(PROJECT_ID)).toBeVisible();
  await visit(next);
  await expect.element(directory(otherProject)).toBeVisible();
  await expect.element(screen.getByText("src/active.ts", { exact: true })).not.toBeInTheDocument();
  await act(() => {
    panels.close(destination);
    panels.close(scopeThreadRef(ENVIRONMENT_ID, root.id));
  });
  await visit(root);
  await expect.element(screen.getByText("follow-origin: question 0")).toBeVisible();
  await expect.element(directory(PROJECT_ID)).not.toBeInTheDocument();
});

it("clears the project page's selection when the active checkout changes", async () => {
  const root = threadWithHistory("project-page-checkout", 1);
  using workspace = await installProjectTravel();
  const lookup = { localId: "lookup", version: "1", scope: "project", access: "read" } as const;
  using _environment = installFakeEnvironment([root], {
    featurePlugins: [{ ...advertisedPlugin, projectOperations: [lookup] }],
  });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID };
  await act(() =>
    router.navigate(pluginPageLink({ id: workspace.pageId, kind: "navigation.page" }, scope)),
  );
  const selection = screen.getByRole("button", { name: "Select result" });
  await userEvent.click(selection);
  await expect.element(selection).toHaveAttribute("aria-pressed", "true");
  const href = router.state.location.href;
  const before = workspace.currentPage;
  const readScope = { ...scope, type: "project" } as const;
  expect(before.instance).toBeDefined();
  expect(before.client.availability(feature, lookup, readScope).available).toBe(true);

  await act(() => updateFakeProject(PROJECT_ID, { title: "Renamed project" }));
  await vi.waitFor(() => expect(readProject(scope)?.title).toBe("Renamed project"));
  await expect.element(selection).toHaveAttribute("aria-pressed", "true");

  expect(workspace.currentPage.client).toBe(before.client);
  await act(() => updateFakeProject(PROJECT_ID, { workspaceRoot: "/workspace/replacement" }));
  await expect.element(selection).toHaveAttribute("aria-pressed", "false");
  expect(router.state.location.href).toBe(href);
  expect(workspace.currentPage.instance).toBe(before.instance);
  expect(before.client.availability(feature, lookup, readScope)).toEqual({
    available: false,
    code: "unavailable",
  });
  expect(workspace.currentPage.client.availability(feature, lookup, readScope).available).toBe(
    true,
  );
});

it.each(["page", "panel"] as const)(
  "travels from a %s through authorized project scopes without carrying thread state",
  async (origin) => {
    await using _viewport = await desktopViewport();
    const root = threadWithHistory(`travel-${origin}`, 1);
    using workspace = await installProjectTravel();
    using _environment = installFakeEnvironment([root], {
      featurePlugins: [
        {
          ...advertisedPlugin,
          projectOperations: [
            { localId: "lookup", version: "1", scope: "project", access: "read" },
          ],
        },
      ],
      extraProjects: [
        { id: otherProject, title: "render", workspaceRoot: "/workspace/other" },
        {
          id: ProjectId.make("archived-project"),
          title: "Not admitted",
          archivedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const router = await workspaceRouter(root);
    await using screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() =>
      origin === "panel"
        ? openWorkspace(root)
        : router.navigate(
            pluginPageLink(
              { id: workspace.pageId, kind: "navigation.page" },
              { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: root.id },
              "decision:old-result",
            ),
          ),
    );
    await expect
      .element(screen.getByRole("button", { name: `Visit ${otherProject}` }))
      .toBeVisible();
    const retained = workspace.latest.get(PROJECT_ID)!;
    const originHref = router.state.location.href;
    expect(retained.getSnapshot()).toEqual([
      { projectId: otherProject, label: "render", generation: expect.any(String) },
      { projectId: PROJECT_ID, label: "render", generation: expect.any(String) },
    ]);
    expect(retained.getSnapshot()).toBe(retained.getSnapshot());
    const lookup = defineFeatureOperation({
      localId: "lookup",
      version: "1",
      scope: "project",
      access: "read",
      input: Schema.Struct({}),
      output: Schema.String,
      error: Schema.Never,
    });
    const scope = {
      type: "project",
      environmentId: ENVIRONMENT_ID,
      projectId: otherProject,
    } as const;
    const refused = { ok: false, code: "invalid-scope" };
    const received: PluginOperationInput[] = [];
    using _reads = answerRpc(WS_METHODS.pluginsInvoke, (request: PluginOperationInput) => {
      received.push(request);
      return Effect.succeed({ requestId: request.requestId, value: "destination" });
    });
    for (const denied of [
      { ...scope, projectId: "archived-project" },
      { ...scope, environmentId: "another-environment" },
      { ...scope, threadId: root.id },
    ]) {
      expect(await retained.readProject!(feature, lookup, {}, { scope: denied })).toMatchObject(
        refused,
      );
    }
    expect(
      await retained.readProject!({ ...feature, releaseId: "v2" }, lookup, {}, { scope }),
    ).toMatchObject(refused);
    expect(received).toHaveLength(0);
    expect(await retained.readProject!(feature, lookup, {}, { scope })).toMatchObject({
      ok: true,
      value: "destination",
    });
    expect(received.map((request) => request.scope)).toEqual([scope]);
    expect(router.state.location.href).toBe(originHref);
    expect(await retained.openProject("foreign-environment-project", workspace.pageId)).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    expect(await retained.openProject(otherProject, "unrelated/release/page")).toEqual({
      status: "refused",
      reason: "scope-mismatch",
    });
    await userEvent.click(screen.getByRole("button", { name: `Visit ${otherProject}` }));
    await expect
      .element(screen.getByRole("region", { name: `Project travel ${otherProject}` }))
      .toBeVisible();
    await vi.waitFor(() => expect(workspace.results).toEqual([{ status: "completed" }]));
    expect(router.state.location.search).toEqual({
      environmentId: ENVIRONMENT_ID,
      projectId: otherProject,
    });
    expect(appAtomRegistry.get(pendingRequestFocusAtom)).toBeNull();
    expect(retained.getSnapshot()).toEqual([]);
    expect(await retained.openProject(PROJECT_ID, workspace.pageId)).toEqual({
      status: "refused",
      reason: "inactive",
    });
    await userEvent.click(screen.getByRole("button", { name: `Visit ${PROJECT_ID}` }));
    await expect
      .element(screen.getByRole("region", { name: `Project travel ${PROJECT_ID}` }))
      .toBeVisible();
    await vi.waitFor(() =>
      expect(workspace.results).toEqual([{ status: "completed" }, { status: "completed" }]),
    );
    expect(router.state.location.search).toEqual({
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
    });
    expect(await retained.openProject(otherProject, workspace.pageId)).toEqual({
      status: "refused",
      reason: "inactive",
    });
    await act(() => router.history.go(-2));
    await vi.waitFor(() => expect(router.state.location.href).toBe(originHref));
    await expect
      .element(screen.getByRole("button", { name: `Visit ${otherProject}` }))
      .toBeVisible();
    expect(await retained.openProject(otherProject, workspace.pageId)).toEqual({
      status: "refused",
      reason: "inactive",
    });
    const current = workspace.latest.get(PROJECT_ID)!;
    await act(() => updateFakeProject(otherProject, null));
    await vi.waitFor(() =>
      expect(current.getSnapshot()).toEqual([
        { projectId: PROJECT_ID, label: "render", generation: expect.any(String) },
      ]),
    );
    expect(await current.openProject(otherProject, workspace.pageId)).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    expect(router.state.location.href).toBe(originHref);
  },
);

it.each([
  "removed",
  "denied",
  "release",
  "page-withdrawn",
  "replaced",
  "elsewhere",
  "redirected",
  "recovery-failed",
] as const)("rechecks an outstanding project travel when its destination is %s", async (change) => {
  const root = threadWithHistory(`pending-travel-${change}`, 1);
  let allowed = true;
  using workspace = await installProjectTravel();
  using _environment = installFakeEnvironment([root], {
    featurePlugins: [advertisedPlugin],
    extraProjects: [{ id: otherProject, title: "render", workspaceRoot: "/workspace/other" }],
    sessionScopes: () => (allowed ? AuthStandardClientScopes : []),
  });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() =>
    change === "page-withdrawn"
      ? openWorkspace(root)
      : router.navigate(
          pluginPageLink(
            { id: workspace.pageId, kind: "navigation.page" },
            { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
          ),
        ),
  );
  await expect.element(page.getByRole("button", { name: `Visit ${otherProject}` })).toBeVisible();
  const retained = workspace.latest.get(PROJECT_ID)!;
  const committed = Promise.withResolvers<void>();
  const settle = Promise.withResolvers<void>();
  using _settle = { [Symbol.dispose]: () => settle.resolve() };
  const navigate = router.navigate.bind(router);
  using navigation = vi.spyOn(router, "navigate").mockImplementationOnce(async (options) => {
    const result = await navigate(options);
    committed.resolve();
    await settle.promise;
    return result;
  });
  let pending: Promise<WorkspaceActionResult> | undefined;
  await act(() => {
    pending = retained.openProject(otherProject, workspace.pageId);
  });
  await committed.promise;
  await expect
    .element(screen.getByRole("region", { name: `Project travel ${otherProject}` }))
    .toBeVisible();
  let replacement: Awaited<ReturnType<typeof installProjectTravel>> | undefined;
  using _replacement = { [Symbol.dispose]: () => replacement?.dispose() };
  using restore = new DisposableStack();
  if (change === "denied") {
    restore.defer(() => {
      allowed = true;
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
    });
    allowed = false;
    await act(() => appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID)));
    await vi.waitFor(() =>
      expect(readEnvironmentScope(ENVIRONMENT_ID, AuthOrchestrationReadScope)).toBe(false),
    );
  } else if (change === "release") {
    await act(async () => {
      replacement = await installProjectTravel("v2");
    });
  } else if (change === "page-withdrawn") {
    await act(() =>
      getUiComposition().reportRenderFailure(workspace.pageId, new Error("page unavailable")),
    );
  } else if (change === "elsewhere" || change === "redirected") {
    const activation = router.history.location.state.pluginProjectNavigation;
    if (!activation) throw new Error("project travel did not mark its destination");
    await act(() =>
      navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: root.id },
        ...(change === "redirected" && {
          state: { pluginProjectNavigation: activation },
        }),
      }),
    );
  } else {
    await act(() =>
      updateFakeProject(
        otherProject,
        change === "replaced"
          ? {
              workspaceRoot: "/workspace/replacement",
              createdAt: "2026-02-01T00:00:00.000Z",
            }
          : null,
      ),
    );
    await vi.waitFor(() =>
      expect(
        readProject({ environmentId: ENVIRONMENT_ID, projectId: otherProject })?.workspaceRoot ??
          null,
      ).toBe(change === "replaced" ? "/workspace/replacement" : null),
    );
    if (change === "recovery-failed") navigation.mockRejectedValueOnce(new Error("route refused"));
  }
  let outcome: WorkspaceActionResult | undefined;
  await act(async () => {
    settle.resolve();
    outcome = await pending;
  });
  expect(outcome).toEqual(
    change === "recovery-failed" ? { status: "failed" } : { status: "refused", reason: "inactive" },
  );
  if (change === "elsewhere" || change === "redirected")
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${root.id}`);
  else if (change === "removed" || change === "replaced")
    expect(router.state.location.search).toEqual({
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
    });
  else if (change !== "recovery-failed")
    expect(router.state.location.pathname).not.toBe(`/extensions/${workspace.pageId}`);
  expect(retained.getSnapshot()).toEqual([]);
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
  visibility.mockReturnValue("visible");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(panel.element().getAttribute("data-presence")).toBe("focused");

  await insert();
  using focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await act(() => window.dispatchEvent(new Event("blur")));
  expect(panel.element().hasAttribute("data-presence")).toBe(false);
  focus.mockReturnValue(true);
  await act(() => window.dispatchEvent(new Event("focus")));
  expect(panel.element().getAttribute("data-presence")).toBe("focused");
});

it("restores a mounted panel after registry replacement without reviving old presence", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("presence-reinstall", 1);
  const resources = [
    { kind: "activity", threadId: root.id, environmentId: ENVIRONMENT_ID, itemId: "example" },
  ] as const;
  let retained: (() => WorkspacePanelProps["operatorPresence"]) | undefined;
  using first = await installWorkspace(resources, "1", (read) => {
    retained = read;
  });
  using _environment = installFakeEnvironment([root], { featurePlugins: [advertisedPlugin] });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));
  const panel = screen.getByRole("button", { name: `Open ${root.id}` });
  await expect.element(panel).toBeVisible();
  const editor = screen.getByRole("textbox", { name: `Message ${root.title}` });
  await editor.click();
  await userEvent.keyboard("a");
  await expect.element(panel).toHaveAttribute("data-presence", "composing");
  const oldRead = retained!;
  expect(oldRead()).toBe("composing");
  await act(() => first.registry.markUnavailable(feature.pluginId, new Error("unloaded")));
  await expect.element(panel).not.toBeInTheDocument();
  expect(oldRead()).toBeUndefined();
  using _replacement = await installWorkspace(resources, "1");
  await expect.element(panel).toBeVisible();
  await editor.click();
  await expect.element(panel).toHaveAttribute("data-presence", "focused");
  expect(oldRead()).toBeUndefined();
});

it("retires a mounted panel when its thread moves to another checkout", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("checkout-move", 1);
  let retained: (() => WorkspacePanelProps["operatorPresence"]) | undefined;
  using _workspace = await installWorkspace(
    [{ kind: "activity", threadId: root.id, environmentId: ENVIRONMENT_ID, itemId: "example" }],
    "1",
    (read) => {
      retained = read;
    },
  );
  using _environment = installFakeEnvironment([root], { featurePlugins: [advertisedPlugin] });
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));
  const panel = screen.getByRole("button", { name: `Open ${root.id}` });
  const editor = screen.getByRole("textbox", { name: `Message ${root.title}` });
  const owner = () =>
    panel
      .element()
      .closest("[data-operator-owner-thread-key]")
      ?.getAttribute("data-operator-owner-thread-key");
  await expect.element(panel).toBeVisible();
  await editor.click();
  await expect.element(panel).toHaveAttribute("data-presence", "focused");
  const atProjectRoot = panel.element();
  const projectRootPresence = retained!;
  const threadKey = owner();

  await act(() =>
    updateFakeThread({ ...root, worktreePath: "/workspace/render-linked" }, { shell: true }),
  );
  await vi.waitFor(() => expect(panel.element()).not.toBe(atProjectRoot));
  expect(projectRootPresence()).toBeUndefined();
  expect(owner()).toBe(threadKey);
  await editor.click();
  await expect.element(panel).toHaveAttribute("data-presence", "focused");
  const inWorktree = panel.element();
  const worktreePresence = retained!;

  // The linked worktree still wins over the project root, so the checkout is unchanged.
  await act(async () => {
    updateFakeProject(PROJECT_ID, { workspaceRoot: "/workspace/elsewhere" });
    await vi.waitFor(() =>
      expect(
        readProject({ environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID })?.workspaceRoot,
      ).toBe("/workspace/elsewhere"),
    );
  });
  expect(panel.element()).toBe(inWorktree);
  expect(worktreePresence()).toBe("focused");
});

it("withdraws operator presence when workspace permissions are revoked", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("presence-forbidden", 1);
  let retained: (() => WorkspacePanelProps["operatorPresence"]) | undefined;
  using workspace = await installWorkspace(
    [{ kind: "activity", threadId: root.id, environmentId: ENVIRONMENT_ID, itemId: "example" }],
    "1",
    (read) => {
      retained = read;
    },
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
  const beforeDenial = retained!;
  expect(beforeDenial()).toBe("focused");
  using _restore = {
    [Symbol.dispose]() {
      allowed = true;
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
    },
  };
  allowed = false;
  await act(() => appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID)));
  await expect.element(panel).not.toHaveAttribute("data-presence");
  expect(document.activeElement).toBe(column);
  expect(beforeDenial()).toBeUndefined();

  allowed = true;
  await act(() => appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID)));
  await expect.element(panel).toHaveAttribute("data-presence", "focused");
  expect(beforeDenial()).toBeUndefined();
  const beforeRelease = retained!;
  expect(beforeRelease()).toBe("focused");
  await act(() => {
    workspace.dispose();
    expect(beforeRelease()).toBeUndefined();
  });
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
  await commands.resetPointer();
  await expect.element(openLead).toHaveFocus();

  // The desktop host draws a popped-out thread in a separate document, never in the side pane.
  const ref = scopeThreadRef(ENVIRONMENT_ID, sibling.id);
  expect(await openThreadPopout(ref, () => import("~/components/threadPopoutChat"))).toBe(true);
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
  await act(() => openWorkspace(sibling));
  const fromPopout = await vi.waitFor(() => {
    const button = Array.from(popout.querySelectorAll("button")).find(
      (node) => node.textContent === `Open ${lead.id}`,
    );
    expect(button?.disabled).toBe(false);
    return button!;
  });
  const before = _workspace.requests.length;
  fromPopout.click();
  const mainApproval = `[data-runtime-request-id="${lead.runtimeRequests![1]!.id}"]`;
  await vi.waitFor(() => expect(document.activeElement?.matches(mainApproval)).toBe(true));
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${lead.id}`);
  expect(fromPopout.isConnected).toBe(true);
  expect(_workspace.requests).toHaveLength(before + 1);
  const toMain = _workspace.requests.at(-1);
  expect(toMain?.status === "pending" ? await toMain.result : toMain).toEqual({
    status: "completed",
    returnFocus: false,
  });
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it("loads a project request whose Activity owner has not synchronized yet", async () => {
  await using _viewport = await desktopViewport();
  const parent = threadWithHistory("loading-activity-parent", 1);
  const child = withRequest({
    ...threadWithHistory("loading-activity-child", 1),
    olderSettled: true,
    sideChatOf: parent.id,
  });
  const root = { ...parent, subagents: [subagent(parent, child)] };
  using workspace = await installWorkspace([requestResource(child)], "2");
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
  expect(workspace.results).toEqual([]);
  loaded.resolve();
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toHaveFocus();
  await expect.element(screen.getByText(`Approve ${child.id}`)).toBeVisible();
  expect(workspace.results).toEqual([{ status: "completed" }]);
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
  using workspace = await installWorkspace([requestResource(sibling)], "2");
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
  await vi.waitFor(() =>
    expect(workspace.results).toEqual([{ status: "refused", reason: "unavailable" }]),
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
  using workspace = await installWorkspace(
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
    expect(workspace.results[index]).toEqual({ status: "refused", reason: "unavailable" });
    await expect.element(open).toBeVisible();
    expect(document.querySelector(`[data-side-chat-pane="${target.id}"]`)).toBeNull();
  }
  expect(reads.get(foreign.id)).toBe(1);
});

describe("closing the tab a request opened", () => {
  const panelRef = (root: FakeThread) => scopeThreadRef(ENVIRONMENT_ID, root.id);
  const selected = (root: FakeThread) =>
    selectSelectedRightPanelSurface(useRightPanelStore.getState().byThreadKey, panelRef(root));

  async function openRequestBesideFile(name: string) {
    const root = threadWithHistory(`${name}-root`, 1);
    const sibling = withRequest(threadWithHistory(`${name}-sibling`, 1), "user_input");
    const workspace = await installWorkspace([requestResource(sibling)], "2");
    const environment = installFakeEnvironment([root, sibling], {
      featurePlugins: [advertisedPlugin],
    });
    const membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () =>
      Effect.succeed({
        [root.id]: { title: root.title, projectId: PROJECT_ID },
        [sibling.id]: { title: sibling.title, projectId: PROJECT_ID },
      }),
    );
    const router = await workspaceRouter(root);
    const focus = startWorkspaceFocus(router);
    const screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() => {
      openWorkspace(root);
      useRightPanelStore.getState().openFile(panelRef(root), "src/math.ts", 1);
    });
    await expect.element(screen.getByRole("button", { name: "math.ts" })).toBeVisible();
    await screen.getByRole("button", { name: "Requests", exact: true }).click();
    const open = screen.getByRole("button", { name: `Open ${sibling.id}` });
    await expect.element(open).toHaveFocus();
    return {
      root,
      sibling,
      screen,
      open,
      [Symbol.asyncDispose]: async () => {
        await screen[Symbol.asyncDispose]();
        focus();
        membership[Symbol.dispose]();
        environment[Symbol.dispose]();
        workspace[Symbol.dispose]();
      },
    };
  }

  it("returns to the panel that asked for the request, with the keyboard, despite a file tab beside it", async () => {
    await using _viewport = await desktopViewport();
    await using scenario = await openRequestBesideFile("close-origin");
    const { root, sibling, screen, open } = scenario;

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(selected(root)).toMatchObject({ kind: "thread" }));
    // Wait for the requested question to receive focus before moving to the tab controls.
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute("data-runtime-request-id")).toBe(
        sibling.runtimeRequests![0]!.id,
      ),
    );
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

const reviewRef = { host: "github.com", repository: "acme/web", number: 7 } as const;
const pullRequests = [
  {
    ...reviewRef,
    url: "https://github.com/acme/web/pull/7",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00.000Z",
    stack: null,
    snapshot: null,
  },
] as const;

it.each(["activity file", "verified source", "reviewed head"] as const)(
  "reveals a child %s and returns keyboard focus to the requesting panel",
  async (kind) => {
    await using _viewport = await desktopViewport();
    const parent = threadWithHistory("source-parent", 1);
    const cwd = "/workspace/render";
    const child = { ...threadWithHistory("source-child", 1), sideChatOf: parent.id, pullRequests };
    const root = { ...parent, subagents: [subagent(parent, child)] };
    const path = "src/workshop.ts";
    const checkoutDigest = "1".repeat(64);
    const sha256 = "2".repeat(64);
    const location = { environmentId: ENVIRONMENT_ID, threadId: child.id, path, line: 82 };
    using workspace = await installWorkspace(
      [
        kind === "verified source"
          ? { kind: "workspace", ...location, projectId: PROJECT_ID, checkoutDigest, sha256 }
          : kind === "reviewed head"
            ? {
                kind: "review",
                ...location,
                projectId: PROJECT_ID,
                ...reviewRef,
                side: "head",
                commit: "a".repeat(40),
                sha256: "b0be68b87f77d1876836d63b18f12baeb2cfd567ef464976a156785aec904593",
              }
            : { kind: "file", ...location },
      ],
      "1",
    );
    using _environment = installFakeEnvironment([root, child], {
      featurePlugins: [advertisedPlugin],
    });
    using _owner = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
      Effect.succeed({
        thread: {
          id: child.id,
          projectId: PROJECT_ID,
          deletedAt: null,
          worktreePath: null,
          pullRequests,
        },
      }),
    );
    const contents = Array.from({ length: 150 }, (_, i) => `const row${i + 1} = true;`).join("\n");
    using _review = answerRpc(
      WS_METHODS.pullRequestsReadRevisionFile,
      (input: PullRequestRevisionFileInput) =>
        Effect.succeed(
          input.host === "github.com" &&
            input.repository === "acme/web" &&
            input.projectId === PROJECT_ID &&
            input.number === 7 &&
            input.path === path &&
            input.side === "head" &&
            input.commit === "a".repeat(40)
            ? { text: contents, reviewed: { side: "head", commit: "a".repeat(40), path } }
            : { status: "unavailable" },
        ),
    );
    const read = vi.fn(
      (input: { cwd: string; relativePath: string; includeSourceIdentity?: boolean }) =>
        Effect.succeed({
          relativePath: input.relativePath,
          contents,
          byteLength: contents.length,
          truncated: false,
          ...(input.includeSourceIdentity ? { sourceIdentity: { checkoutDigest, sha256 } } : {}),
        }),
    );
    using _file = answerRpc(WS_METHODS.projectsReadFile, (input: Parameters<typeof read>[0]) =>
      input.relativePath === path
        ? read(input)
        : Effect.succeed({
            relativePath: input.relativePath,
            exists: false,
            contents: "",
            byteLength: 0,
            truncated: false,
          }),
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
    if (kind === "reviewed head") {
      expect(read).not.toHaveBeenCalled();
      return;
    }
    expect(read).toHaveBeenCalledWith({
      cwd,
      relativePath: path,
      ...(kind === "verified source" ? { includeSourceIdentity: true } : {}),
    });
  },
);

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
  const sha256 = "796c06772295d9604559518dc7fd2e3a2bc14970902a6fda43d636b29d6b27fc";
  stack.use(
    answerRpc(WS_METHODS.projectsReadFile, () =>
      Effect.succeed({
        relativePath: path,
        sourceIdentity: {
          checkoutDigest,
          sha256,
        },
        contents,
        byteLength: contents.length,
        truncated: false,
      }),
    ),
  );
  const notice = stack.use(vi.spyOn(toastManager, "add").mockReturnValue("source-refused"));
  return { checkoutDigest, sha256, scrolling: scrolling.promise, notice };
}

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
    await vi.waitFor(() =>
      expect(workspace.results).toEqual([
        {
          status: "refused",
          reason: change === "permission-revoked" ? "permission-denied" : "unavailable",
        },
      ]),
    );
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

describe("project page request navigation", () => {
  const pageLink = (threadId?: ThreadId) =>
    pluginPageLink(
      { id: pluginId + "/project", kind: "navigation.page" },
      { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, ...(threadId && { threadId }) },
    );

  async function installPage(owner: FakeThread, version = "2") {
    const result = vi.fn();
    const address = {
      kind: "runtime-request" as const,
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      threadId: owner.id,
      requestId: owner.runtimeRequests!.at(-1)!.id,
    };
    let source: NonNullable<PluginPageProps["actions"]>["openSource"];
    let request: NonNullable<PluginPageProps["actions"]>["openRuntimeRequest"] | undefined;
    function ProjectPage({ actions }: PluginPageProps) {
      const { openRuntimeRequest, openSource } = actions ?? {};
      source = openSource;
      request = openRuntimeRequest;
      return (
        <button
          type="button"
          disabled={!openRuntimeRequest}
          onClick={() =>
            void openRuntimeRequest?.({ ...address, kind: "runtime-request" }).then(result)
          }
        >
          Open project request
        </button>
      );
    }
    const installation = await initializeFederatedFeaturePlugins(
      undefined,
      {
        format: 1,
        plugins: [
          {
            enabled: true,
            release: {
              ...feature,
              contributions: [
                { localId: "project", kind: "navigation.page", title: "Project", order: 0 },
              ],
              projectWorkers: [{ localId: "reader", version: 1, evidence: { version } }],
            },
          },
        ],
      },
      async (release) => ({
        uiPlugin: {
          ...release,
          target: "web",
          contributions: [{ localId: "project", kind: "navigation.page", Component: ProjectPage }],
        },
      }),
    );
    return {
      address,
      result,
      source: () => source,
      request: () => request,
      ...installation,
      [Symbol.dispose]: installation.dispose,
    };
  }

  it.each([
    { outcome: "restores the exact project page", change: "cancel" },
    { outcome: "returns after the owner disappears", change: "deleted" },
    { outcome: "keeps a newer navigation to the same thread", change: "replace" },
  ])("$outcome when a project source reveal fails after navigation", async ({ change }) => {
    await using _viewport = await desktopViewport();
    const root = threadWithHistory(`source-origin-${change}`, 1);
    const target = threadWithHistory(`source-destination-${change}`, 1);
    using workspace = await installPage(withRequest(target));
    using _environment = installFakeEnvironment([root, target], {
      featurePlugins: [advertisedPlugin],
    });
    const router = await workspaceRouter(root);
    await using screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() =>
      router.navigate(
        pluginPageLink(
          { id: pluginId + "/project", kind: "navigation.page" },
          { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
          "symbol:workshop",
        ),
      ),
    );
    const open = screen.getByRole("button", { name: "Open project request" });
    await expect.element(open).toBeEnabled();
    const origin = router.state.location;
    const path = "src/workshop.ts";
    using stack = new DisposableStack();
    const { scrolling, checkoutDigest, sha256, notice } = await holdSourceReveal(
      stack,
      target,
      path,
    );
    const result = workspace.source()!({
      kind: "workspace",
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      threadId: target.id,
      path,
      line: 2,
      checkoutDigest,
      sha256,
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

  it.each(["replacement", "keyboard", "revocation", "deadline"] as const)(
    "respects %s while an approval is waiting for focus",
    async (change) => {
      await using _viewport = await desktopViewport();
      await page.viewport(840, 800);
      const root = threadWithHistory(`approval-origin-${change}`, 1);
      const target = withRequest(threadWithHistory(`approval-owner-${change}`, 1));
      const owner = scopeThreadRef(ENVIRONMENT_ID, target.id);
      using workspace = await installPage(target);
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
      await act(() => router.navigate(pageLink()));
      const open = screen.getByRole("button", { name: "Open project request" });
      const approval = screen.getByRole("group", { name: "Command approval" });
      if (change === "replacement") {
        await act(() => {
          const panels = useRightPanelStore.getState();
          panels.openFile(owner, "src/math.ts", 1);
          panels.requestMaximize(owner);
        });
        await open.click();
        await expect.element(approval).toHaveFocus();
        await vi.waitFor(() =>
          expect(workspace.result).toHaveBeenLastCalledWith({ status: "completed" }),
        );
        router.history.back();
        await expect.element(open).toBeEnabled();
      }

      workspace.result.mockClear();
      const settled = Promise.withResolvers<WorkspaceActionResult>();
      workspace.result.mockImplementationOnce(settled.resolve);
      using failure = vi.spyOn(toastManager, "add").mockReturnValue("request-refused");
      const origin = router.state.location;
      screen.container.dataset.workspaceUnavailable = "true";
      await open.click();
      await expect.element(approval).toBeVisible();
      expect(appAtomRegistry.get(pendingRequestFocusAtom)?.requestId).toBe(
        target.runtimeRequests![0]!.id,
      );
      expect(workspace.result).not.toHaveBeenCalled();
      const destination = router.state.location;
      if (change === "deadline") {
        expect(
          Option.getOrNull(appAtomRegistry.get(environmentThreadDetails.stateAtom(owner)).data)
            ?.runtimeRequests[0]?.status,
        ).toBe("pending");
        expect(await settled.promise).toEqual({ status: "refused", reason: "unavailable" });
        expect(appAtomRegistry.get(pendingRequestFocusAtom)).toBeNull();
        delete screen.container.dataset.workspaceUnavailable;
        await expect.element(open).toBeEnabled();
        expect(router.state.location.state.__TSR_key).toBe(origin.state.__TSR_key);
        expect(failure).toHaveBeenCalledWith({ type: "error", title: "Unavailable" });
        expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(
          false,
        );
        return;
      }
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
          expect(AsyncResult.getOrElse(appAtomRegistry.get(session), () => null)?.scopes).toEqual(
            [],
          ),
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
      expect(workspace.result).not.toHaveBeenCalledWith({ status: "completed" });
      expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(
        false,
      );
    },
  );

  it("reveals only the verified linked PR base from a threadless page, including a deleted path", async () => {
    await using _viewport = await desktopViewport();
    const root = threadWithHistory("review-project", 1);
    const target = { ...threadWithHistory("review-owner", 1), pullRequests };
    using workspace = await installPage(withRequest(target));
    using _environment = installFakeEnvironment([root, target], {
      featurePlugins: [advertisedPlugin],
    });
    const source = {
      kind: "review",
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      threadId: target.id,
      ...reviewRef,
      side: "base",
      commit: "c".repeat(40),
      path: "src/gone.ts",
      line: 2,
      sha256: "e7de5e5eb963b0d51ede8da4e7a56479650a87f1b2b46bcd318af47c38cca0bf",
    } as const;
    let linked = true;
    using _owner = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
      Effect.sync(() => ({
        thread: {
          id: target.id,
          projectId: PROJECT_ID,
          deletedAt: null,
          worktreePath: null,
          pullRequests: linked ? pullRequests : [],
        },
      })),
    );
    const text = "\ufeffbefore\r\nold name\r\n";
    const reviewed = { side: "base", commit: source.commit, path: source.path };
    let unlinkDuringRead = false;
    using _review = answerRpc(WS_METHODS.pullRequestsReadRevisionFile, (input: { path: string }) =>
      Effect.sync(() => {
        if (unlinkDuringRead) linked = false;
        if (input.path === "missing.ts") return { status: "unavailable" };
        if (input.path === "legacy.ts") return { text };
        return { text, reviewed };
      }),
    );
    const router = await workspaceRouter(root);
    await using screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() => router.navigate(pageLink()));
    await expect
      .element(screen.getByRole("button", { name: "Open project request" }))
      .toBeEnabled();
    const open = workspace.source()!;
    const origin = router.state.location.href;
    for (const mismatch of [
      { path: "missing.ts" },
      { path: "legacy.ts" },
      { path: "replacement.ts" },
      { side: "head" },
      { commit: "b".repeat(40) },
      { line: 20 },
    ] as const) {
      expect(await open({ ...source, ...mismatch })).toEqual({
        status: "refused",
        reason: "unavailable",
      });
    }
    expect(await open({ ...source, number: 8 })).toEqual({
      status: "refused",
      reason: "scope-mismatch",
    });
    expect(await open({ ...source, sha256: "0".repeat(64) })).toEqual({
      status: "refused",
      reason: "source-changed",
    });
    unlinkDuringRead = true;
    expect(await open(source)).toEqual({ status: "refused", reason: "scope-mismatch" });
    expect(router.state.location.href).toBe(origin);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    linked = true;
    unlinkDuringRead = false;
    const outcome = open(source);
    await expect
      .element(
        page.getByRole("dialog", { name: /acme\/web#7 · base@cccccccccccc · src\/gone.ts:2/ }),
      )
      .toBeVisible();
    expect(await outcome).toEqual({ status: "completed" });
    await expect.element(page.getByRole("dialog").getByText("old name")).toBeVisible();
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${target.id}`);
    await userEvent.keyboard("{Escape}");
    await act(() => router.history.back());
    await expect
      .element(screen.getByRole("button", { name: "Open project request" }))
      .toBeEnabled();
    expect(await open(source)).toEqual({ status: "refused", reason: "inactive" });
  });

  it("checks the project checkout and current file bytes before revealing a source line", async () => {
    await using _viewport = await desktopViewport();
    const root = threadWithHistory("source-project", 1);
    const target = threadWithHistory("source-owner", 1);
    using workspace = await installPage(withRequest(target));
    using _environment = installFakeEnvironment([root, target], {
      featurePlugins: [advertisedPlugin],
    });
    let editPending = false;
    let edited = false;
    let moved = false;
    using _owner = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
      Effect.sync(() => {
        if (editPending) edited = true;
        return {
          thread: {
            id: target.id,
            projectId: PROJECT_ID,
            deletedAt: null,
            worktreePath: moved ? "/workspace/other" : null,
          },
        };
      }),
    );
    const path = "src/workshop.ts";
    const contents = "first\nsecond\nthird";
    const reads: string[] = [];
    using _file = answerRpc(
      WS_METHODS.projectsReadFile,
      ({ cwd, relativePath }: { cwd: string; relativePath: string }) => {
        if (relativePath === "removed.ts")
          return Effect.succeed({
            relativePath,
            exists: false,
            contents: "",
            byteLength: 0,
            truncated: false,
          });
        if (relativePath === "renamed.ts")
          return Effect.succeed({
            relativePath: "replacement.ts",
            contents,
            byteLength: contents.length,
            truncated: false,
          });
        if (relativePath === "moved.ts") moved = true;
        if (relativePath === "late.ts") editPending = true;
        if (relativePath === path) reads.push(cwd);
        return Effect.succeed({
          relativePath,
          sourceIdentity: {
            checkoutDigest: "1".repeat(64),
            sha256: edited
              ? "3".repeat(64)
              : "796c06772295d9604559518dc7fd2e3a2bc14970902a6fda43d636b29d6b27fc",
          },
          contents: edited ? contents.replace("second", "edited") : contents,
          byteLength: contents.length,
          truncated: false,
        });
      },
    );
    const router = await workspaceRouter(root);
    await using screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() => router.navigate(pageLink()));
    await expect
      .element(screen.getByRole("button", { name: "Open project request" }))
      .toBeEnabled();
    const open = workspace.source()!;
    const source = {
      kind: "workspace",
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      threadId: target.id,
      path,
      line: 2,
      checkoutDigest: "1".repeat(64),
      sha256: "796c06772295d9604559518dc7fd2e3a2bc14970902a6fda43d636b29d6b27fc",
    } as const;
    const { sha256: _digest, ...unverified } = source;
    expect(await open(unverified)).toEqual({ status: "refused", reason: "unavailable" });
    const reviewedHead = { ...source, revision: "head" };
    expect(await open(reviewedHead)).toEqual({ status: "refused", reason: "unavailable" });
    for (const missing of ["removed.ts", "renamed.ts"]) {
      expect(await open({ ...source, path: missing })).toEqual({
        status: "refused",
        reason: "unavailable",
      });
    }
    expect(await open({ ...source, path: "moved.ts" })).toEqual({
      status: "refused",
      reason: "scope-mismatch",
    });
    moved = false;
    expect(await open({ ...source, checkoutDigest: "0".repeat(64) })).toMatchObject({
      status: "refused",
      reason: "scope-mismatch",
    });
    expect(await open({ ...source, path: "late.ts" })).toEqual({
      status: "refused",
      reason: "source-changed",
    });
    expect(edited).toBe(true);
    editPending = false;
    edited = false;
    expect(await open({ ...source, sha256: "0".repeat(64) })).toEqual({
      status: "refused",
      reason: "source-changed",
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const outcome = open(source);
    await expect.element(page.getByRole("dialog", { name: /workshop.ts:2/ })).toBeVisible();
    expect(await outcome).toEqual({ status: "completed" });
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${target.id}`);
    expect(await open(source)).toMatchObject({ status: "refused", reason: "inactive" });
    expect(new Set(reads)).toEqual(new Set(["/workspace/render"]));
    await userEvent.keyboard("{Escape}");
    await act(() => router.history.back());
    await expect
      .element(screen.getByRole("button", { name: "Open project request" }))
      .toBeEnabled();
    expect(await open(source)).toEqual({ status: "refused", reason: "inactive" });
    const { line: _line, ...fileOnly } = unverified;
    const retry = workspace.source()!(fileOnly);
    await expect
      .element(page.getByRole("dialog", { name: "Read-only · src/workshop.ts" }))
      .toBeVisible();
    expect(await retry).toEqual({ status: "completed" });
  });

  it.each(["permission loss", "plugin disposal"] as const)(
    "refuses a pending and retained source action after %s",
    async (change) => {
      const owner = withRequest(threadWithHistory("source-revoked", 1));
      using workspace = await installPage(owner);
      let canReadFiles = true;
      const sessionScopes = () =>
        AuthStandardClientScopes.filter(
          (scope) => canReadFiles || scope !== AuthFilesystemReadScope,
        );
      using _environment = installFakeEnvironment([owner], {
        featurePlugins: [advertisedPlugin],
        sessionScopes,
      });
      const fakeFetch = globalThis.fetch;
      using _permissions = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const response = await fakeFetch(input, init);
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          window.location.href,
        );
        return url.pathname === "/api/auth/session"
          ? Response.json({ ...(await response.json()), ...authScopeResponse(sessionScopes()) })
          : response;
      });
      using _owner = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
        Effect.succeed({
          thread: { id: owner.id, projectId: PROJECT_ID, deletedAt: null, worktreePath: null },
        }),
      );
      const reading = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const path = "src/workshop.ts";
      const checkoutDigest = "1".repeat(64);
      using _file = answerRpc(
        WS_METHODS.projectsReadFile,
        ({ relativePath }: { relativePath: string }) => {
          if (relativePath !== path) {
            return Effect.succeed({
              relativePath,
              exists: false,
              contents: "",
              byteLength: 0,
              truncated: false,
            });
          }
          reading.resolve();
          return Effect.promise(() => reply.promise).pipe(
            Effect.as({
              relativePath: path,
              contents: "file text",
              byteLength: 9,
              truncated: false,
              sourceIdentity: { checkoutDigest, sha256: "2".repeat(64) },
            }),
          );
        },
      );
      const router = await workspaceRouter(owner);
      await using screen = await renderAppRoot(router);
      await expect.element(screen.getByText(`${owner.id}: question 0`)).toBeVisible();
      await using _restoreGrant = {
        async [Symbol.asyncDispose]() {
          if (canReadFiles) return;
          canReadFiles = true;
          await act(() =>
            appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID)),
          );
          await vi.waitFor(() =>
            expect(readEnvironmentScope(ENVIRONMENT_ID, AuthFilesystemReadScope)).toBe(true),
          );
        },
      };
      await act(() => router.navigate(pageLink()));
      await expect
        .element(screen.getByRole("button", { name: "Open project request" }))
        .toBeEnabled();
      const open = workspace.source()!;
      const source = {
        kind: "workspace",
        environmentId: ENVIRONMENT_ID,
        projectId: PROJECT_ID,
        threadId: owner.id,
        checkoutDigest,
        path,
      } as const;
      const origin = router.state.location.href;
      const pending = open(source);
      await Promise.race([
        reading.promise,
        pending.then((result) => {
          throw new Error(
            `Source request settled before reading the file: ${JSON.stringify(result)}`,
          );
        }),
      ]);
      if (change === "plugin disposal") {
        await act(() =>
          workspace.registry.markUnavailable(pluginId, new Error("Disabled in host")),
        );
      } else {
        canReadFiles = false;
        await act(() =>
          appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID)),
        );
        await vi.waitFor(() =>
          expect(readEnvironmentScope(ENVIRONMENT_ID, AuthFilesystemReadScope)).toBe(false),
        );
      }
      reply.resolve();
      const reason = change === "plugin disposal" ? "inactive" : "permission-denied";
      expect(await pending).toEqual({ status: "refused", reason });
      expect(await open(source)).toEqual({ status: "refused", reason });
      expect(router.state.location.href).toBe(origin);
      await expect
        .element(page.getByRole("dialog", { name: /workshop.ts/ }))
        .not.toBeInTheDocument();
    },
  );

  it("rechecks a linked checkout move and supersedes the first read before revealing edited bytes", async () => {
    await using _viewport = await desktopViewport();
    const root = threadWithHistory("linked-source-project", 1);
    const target = threadWithHistory("linked-source-owner", 1);
    const linked = "/workspace/linked";
    let worktreePath: string | null = linked;
    using workspace = await installPage(withRequest(target));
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
    await act(() => router.navigate(pageLink()));
    await expect
      .element(screen.getByRole("button", { name: "Open project request" }))
      .toBeEnabled();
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
    expect(reads).toEqual([linked, linked]);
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
    expect(reads).toEqual([
      linked,
      linked,
      "/workspace/render",
      "/workspace/render",
      "/workspace/render",
    ]);
  });

  it("opens the exact question without a source thread and returns on Back or resolution before focus", async () => {
    await using _viewport = await desktopViewport();
    const root = threadWithHistory("page-origin", 1);
    const owner = withRequest(
      withRequest(
        {
          ...threadWithHistory("page-owner", 1),
          sideChatOf: root.id,
        },
        "user_input",
        "Other question",
      ),
      "user_input",
      "Exact question",
    );
    using project = await installPage(owner);
    using _environment = installFakeEnvironment([root, owner], {
      featurePlugins: [advertisedPlugin],
    });
    using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () =>
      Effect.succeed({ [owner.id]: { title: owner.title, projectId: PROJECT_ID } }),
    );
    const router = await workspaceRouter(root);
    using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
    await using screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() => router.navigate(pageLink()));
    const open = screen.getByRole("button", { name: "Open project request" });
    await expect.element(open).toBeEnabled();
    const origin = router.state.location.href;
    const retained = project.request()!;
    const target = scopeThreadRef(ENVIRONMENT_ID, owner.id);
    await act(() => {
      const panels = useRightPanelStore.getState();
      panels.openFile(target, "src/math.ts", 1);
      panels.setMaximized(target, true);
    });
    await open.click();
    await vi.waitFor(() => expect(project.result).toHaveBeenCalledWith({ status: "completed" }));
    await expect.element(screen.getByText("Exact question")).toBeVisible();
    await expect.element(screen.getByText("Other question")).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute("data-runtime-request-id")).toBe(
        project.address.requestId,
      ),
    );
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${owner.id}`);
    expect(await retained(project.address)).toEqual({ status: "refused", reason: "inactive" });
    await act(() => router.history.back());
    await expect.element(open).toBeEnabled();
    expect(router.state.location.href).toBe(origin);
    expect(await retained(project.address)).toEqual({ status: "refused", reason: "inactive" });

    await openThreadPopout(target, () => import("~/components/threadPopoutChat"));
    const popout = threadPopoutWindow(target)?.document;
    if (!popout) throw new Error("The thread pop-out did not open.");
    const selector = `[data-chat-thread-key="${CSS.escape(scopedThreadKey(target))}"] [data-runtime-request-id="${project.address.requestId}"]`;
    await vi.waitFor(() => expect(popout.querySelector("[data-chat-thread-key]")).not.toBeNull());
    await open.click();
    await vi.waitFor(() => expect(popout.activeElement).toBe(popout.querySelector(selector)));
    await vi.waitFor(() =>
      expect(project.result).toHaveBeenLastCalledWith({ status: "completed", returnFocus: false }),
    );
    expect(router.state.location.href).toBe(origin);
    await act(() => closeThreadPopout(target));

    project.result.mockClear();
    using failure = vi.spyOn(toastManager, "add").mockReturnValue("request-refused");
    using _resolution = {
      [Symbol.dispose]: router.subscribe("onBeforeNavigate", ({ toLocation }) => {
        if (toLocation.pathname !== `/${ENVIRONMENT_ID}/${owner.id}`) return;
        const request = owner.runtimeRequests![1]!;
        updateFakeThread({
          ...owner,
          runtimeRequests: [
            owner.runtimeRequests![0]!,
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
    expect(project.result).toHaveBeenCalledWith({ status: "refused", reason: "unavailable" });
    await expect.element(screen.getByText("Other question")).not.toBeInTheDocument();
    expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
  });

  it("refuses scope mismatches, missing requests and membership changes before leaving the page", async () => {
    const root = threadWithHistory("page-source", 1);
    const owner = withRequest(threadWithHistory("page-approval", 1));
    using project = await installPage(owner);
    using _environment = installFakeEnvironment([root, owner], {
      featurePlugins: [advertisedPlugin],
    });
    let reads = 0;
    using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () =>
      Effect.succeed({
        [root.id]: { title: root.title, projectId: PROJECT_ID },
        [owner.id]: { title: owner.title, projectId: ++reads === 4 ? otherProject : PROJECT_ID },
      }),
    );
    const router = await workspaceRouter(root);
    await using screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() => router.navigate(pageLink(root.id)));
    const open = screen.getByRole("button", { name: "Open project request" });
    await expect.element(open).toBeEnabled();
    const origin = router.state.location.href;
    const refused = async (reason: string) => {
      project.result.mockClear();
      await open.click();
      await vi.waitFor(() =>
        expect(project.result).toHaveBeenCalledWith({ status: "refused", reason }),
      );
      expect(router.state.location.href).toBe(origin);
    };
    project.address.projectId = otherProject;
    await refused("scope-mismatch");
    expect(reads).toBe(0);
    project.address.projectId = PROJECT_ID;
    project.address.requestId = RuntimeRequestId.make("not-pending");
    await refused("unavailable");
    project.address.requestId = owner.runtimeRequests![0]!.id;
    await refused("unavailable");
    expect(reads).toBe(4);
    expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
  });

  it.each(["different release", "missing execution evidence"] as const)(
    "withholds the action from a page with %s",
    async (reason) => {
      const owner = withRequest(threadWithHistory("page-inactive", 1));
      using _project = await installPage(
        owner,
        reason === "missing execution evidence" ? "1" : "2",
      );
      using _environment = installFakeEnvironment([owner], {
        featurePlugins: [
          reason === "different release"
            ? { ...advertisedPlugin, releaseId: "v2" }
            : advertisedPlugin,
        ],
      });
      const router = await workspaceRouter(owner);
      await using screen = await renderAppRoot(router);
      await expect.element(screen.getByText(`${owner.id}: question 0`)).toBeVisible();
      await act(() => router.navigate(pageLink()));
      await expect
        .element(screen.getByRole("button", { name: "Open project request" }))
        .toBeDisabled();
    },
  );

  it("cancels a page navigation when read permission is revoked during membership validation", async () => {
    const owner = withRequest(threadWithHistory("page-revoked", 1));
    using project = await installPage(owner);
    let allowed = true;
    using _environment = installFakeEnvironment([owner], {
      featurePlugins: [advertisedPlugin],
      sessionScopes: () => (allowed ? AuthStandardClientScopes : []),
    });
    const started = Promise.withResolvers<void>();
    using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () => {
      started.resolve();
      return Effect.never;
    });
    const router = await workspaceRouter(owner);
    await using screen = await renderAppRoot(router);
    await expect.element(screen.getByText(`${owner.id}: question 0`)).toBeVisible();
    await act(() => router.navigate(pageLink()));
    const open = screen.getByRole("button", { name: "Open project request" });
    await expect.element(open).toBeEnabled();
    const origin = router.state.location.href;
    const retained = project.request()!;
    await open.click();
    await started.promise;
    using _restoreGrant = {
      [Symbol.dispose]() {
        allowed = true;
        appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
      },
    };
    allowed = false;
    await act(() => appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID)));
    await expect.element(open).toBeDisabled();
    await vi.waitFor(() =>
      expect(project.result).toHaveBeenCalledWith({ status: "refused", reason: "unavailable" }),
    );
    expect(router.state.location.href).toBe(origin);
    expect(await retained(project.address)).toEqual({
      status: "refused",
      reason: "permission-denied",
    });
    expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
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
          disconnectFakeSessions(
            new ConnectionBlockedError({ reason: "permission", detail: "Access revoked" }),
          );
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
