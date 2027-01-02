import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, NodeId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectReadFileInput } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type {
  WorkspacePanelProps,
  WorkspaceResource,
  WorkspaceSourceLocation,
  WorkspaceSourceResult,
} from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import * as Effect from "effect/Effect";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { toastManager } from "~/components/ui/toast";
import { installUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { selectSelectedRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { closeThreadPopout, openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  publishFakeThread,
  threadWithHistory,
  withRequest,
  type FakeThread,
} from "./fakeEnvironment";
import { act, render } from "./render";
import { pressKeys } from "./browserActions";

const pluginId = "example/request-workspace";
const contributionId = `${pluginId}/requests`;
const panel = {
  localId: "requests",
  kind: "workspace.panel",
  title: "Requests",
  order: 0,
} as const;
const release = {
  format: 1,
  pluginId,
  releaseId: "v1",
  ...uiHostCompatibility,
  contributions: [panel],
  artifacts: { web: { entry: "/federation/requests/mf-manifest.json", expose: "./ui" } },
} as const;
const advertisedPlugin = {
  pluginId,
  releaseId: release.releaseId,
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  operations: [],
  available: true,
  generation: "server-generation",
  projectExecutionEvidence: { includeArchived: false },
};

function requestResource(thread: FakeThread): WorkspaceResource {
  return {
    environmentId: ENVIRONMENT_ID,
    threadId: thread.id,
    kind: "runtime-request",
    requestId: thread.runtimeRequests!.at(-1)!.id,
  };
}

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
    status: "completed",
    result: null,
    startedAt: run.requestedAt,
    completedAt: run.requestedAt,
    updatedAt: run.requestedAt,
  };
}

function installWorkspace(
  resources: ReadonlyArray<WorkspaceResource>,
  onResult: (result: WorkspaceSourceResult) => void,
  source?: WorkspaceSourceLocation,
) {
  function Panel({ actions }: WorkspacePanelProps) {
    const sourceButton = source && (
      <button
        key="source"
        type="button"
        onClick={() => actions.openSource?.(source).then(onResult)}
      >
        Open source
      </button>
    );
    const resourceButtons = resources.map((resource) => (
      <button
        key={JSON.stringify(resource)}
        type="button"
        data-available={actions.canOpenResource?.(resource)}
        disabled={resource.kind !== "thread" && actions.canOpenResource?.(resource) === false}
        onClick={() => {
          const opened = actions.openResource(resource);
          if (opened.status === "pending") void opened.result.then(onResult);
          else onResult(opened);
        }}
      >
        {resource.kind === "thread"
          ? `Open ${resource.targetThreadId} ${resource.targetEnvironmentId ?? "locally"}`
          : `Open ${resource.threadId}`}
      </button>
    ));
    return [sourceButton, ...resourceButtons];
  }
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  registry.register(release, {
    uiPlugin: { ...release, target: "web", contributions: [{ ...panel, Component: Panel }] },
  });
  return { registry, [Symbol.dispose]: installUiComposition(registry) };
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
  return render(<AppRoot router={router} />, {
    container: Object.assign(document.createElement("div"), { id: "root" }),
    router: false,
  });
}

async function desktopViewport(): Promise<AsyncDisposable> {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1440, 900);
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
}

it("loads unlisted sibling and deep project requests into the host chat", async () => {
  await using _viewport = await desktopViewport();
  const parent = threadWithHistory("request-family", 1);
  const root = { ...threadWithHistory("project-request-root", 1), sideChatOf: parent.id };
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
  const otherProject = ProjectId.make("other-request-project");
  const foreign = withRequest(threadWithHistory("foreign-request", 1));
  const result = rs.fn();
  using _toast = rs.spyOn(toastManager, "add").mockReturnValue("request-unavailable");
  using _workspace = installWorkspace(
    [requestResource(sibling), requestResource(deep), requestResource(foreign)],
    result,
  );
  using _environment = installFakeEnvironment([root, parent, sibling, branch, deep, foreign], {
    featurePlugins: [advertisedPlugin],
  });
  using _membership = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
    ({ threadIds }: { threadIds: ReadonlyArray<ThreadId> }) =>
      Effect.succeed(
        Object.fromEntries(
          threadIds.map((id) => [
            id,
            { title: id, projectId: id === foreign.id ? otherProject : PROJECT_ID },
          ]),
        ),
      ),
  );
  const router = await workspaceRouter(root);
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));

  await expect.element(screen.getByRole("button", { name: `Open ${sibling.id}` })).toBeEnabled();
  await screen.getByRole("button", { name: `Open ${foreign.id}` }).click();
  await rs.waitFor(() =>
    expect(result).toHaveBeenCalledExactlyOnceWith({ status: "refused", reason: "unavailable" }),
  );
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${root.id}`);
  expect(document.querySelector(`[data-side-chat-pane="${foreign.id}"]`)).toBeNull();
  await screen.getByRole("button", { name: `Open ${sibling.id}` }).click();
  const siblingNotice = screen.getByText(
    "Provider process is gone. Interrupt or restart the run to respond.",
  );
  await expect.element(siblingNotice).toBeVisible();
  const siblingSelector = `[data-side-chat-pane="${sibling.id}"] [data-runtime-request-id="${sibling.runtimeRequests![0]!.id}"]`;
  await rs.waitFor(() =>
    expect(document.activeElement).toBe(document.querySelector(siblingSelector)),
  );

  await act(() =>
    useRightPanelStore.getState().openFile(scopeThreadRef(ENVIRONMENT_ID, root.id), "src/math.ts"),
  );
  const fileTab = screen.getByRole("button", { name: "math.ts", exact: true });
  await expect.element(fileTab).toBeVisible();
  await screen.getByRole("button", { name: "Requests", exact: true }).click();
  const openDeep = screen.getByRole("button", { name: `Open ${deep.id}` });
  await expect.element(screen.getByRole("button", { name: `Open ${sibling.id}` })).toBeFocused();
  await pressKeys("{Tab}");
  await expect.element(openDeep).toBeFocused();
  await pressKeys("{Enter}");
  await expect.element(screen.getByText("What happens next?")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Fixture option/ })).toBeDisabled();
  const deepSelector = `[data-side-chat-pane="${deep.id}"] [data-runtime-request-id="${deep.runtimeRequests![1]!.id}"]`;
  await rs.waitFor(() => expect(document.activeElement).toBe(document.querySelector(deepSelector)));
  await expect.element(screen.getByText("Earlier question")).not.toBeAttached();
  const closeDeep = screen.getByRole("button", { name: `Close ${deep.title}` });
  await closeDeep.focus();
  await pressKeys("{Enter}");
  await expect.element(closeDeep).not.toBeAttached();
  await expect.element(openDeep).toBeFocused();
  await expect.element(fileTab).toBeVisible();

  await openDeep.click();
  await rs.waitFor(() => expect(document.activeElement).toBe(document.querySelector(deepSelector)));
  await fileTab.click();
  await expect.element(fileTab).toHaveAttribute("aria-pressed", "true");
  const deepTab = screen.getByRole("button", { name: new RegExp(`^${deep.title}`) });
  await deepTab.click();
  await expect.element(deepTab).toHaveAttribute("aria-pressed", "true");
  await closeDeep.click();
  await expect.element(closeDeep).not.toBeAttached();
  await expect.element(fileTab).toHaveAttribute("aria-pressed", "true");

  await screen.getByRole("button", { name: "Requests", exact: true }).click();
  await openDeep.click();
  await rs.waitFor(() => expect(document.activeElement).toBe(document.querySelector(deepSelector)));
  const closeRequests = screen.getByRole("button", { name: "Close Requests", exact: true });
  await closeRequests.click();
  await expect.element(closeRequests).not.toBeAttached();
  await expect.element(deepTab).toHaveAttribute("aria-pressed", "true");
  await closeDeep.click();
  await expect.element(closeDeep).not.toBeAttached();
  await expect.element(fileTab).toHaveAttribute("aria-pressed", "true");

  await act(() =>
    useRightPanelStore.getState().openFile(scopeThreadRef(ENVIRONMENT_ID, root.id), "src/other.ts"),
  );
  const closeOther = screen.getByRole("button", { name: "Close other.ts", exact: true });
  await closeOther.click();
  await expect.element(closeOther).not.toBeAttached();
  await expect.element(fileTab).toHaveAttribute("aria-pressed", "true");
  await act(() => openWorkspace(root));
  await expect.element(openDeep).toBeVisible();

  const ref = scopeThreadRef(ENVIRONMENT_ID, sibling.id);
  const frame = document.createElement("iframe");
  document.body.appendChild(frame);
  using _frame = {
    [Symbol.dispose]: () => {
      closeThreadPopout(ref);
      frame.remove();
    },
  };
  using _window = rs.spyOn(window, "open").mockReturnValue(frame.contentWindow);
  await act(() => openThreadPopout(ref, () => import("~/components/threadPopoutChat")));
  const popout = threadPopoutWindow(ref)?.document;
  if (!popout) throw new Error("The request owner's pop-out did not open.");
  const approval = `[data-runtime-request-id="${sibling.runtimeRequests![0]!.id}"]`;
  await rs.waitFor(() => expect(popout.querySelector(approval)).not.toBeNull());
  await screen.getByRole("button", { name: `Open ${sibling.id}` }).click();
  await rs.waitFor(() => expect(popout.activeElement).toBe(popout.querySelector(approval)));
  await expect.element(openDeep).toBeVisible();
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it("opens only recorded linked worker threads that the workspace host can reach", async () => {
  await using _viewport = await desktopViewport();
  const parent = threadWithHistory("worker-parent", 1);
  const local = { ...threadWithHistory("local-worker", 1), sideChatOf: parent.id };
  const remote = threadWithHistory("linked-worker", 1);
  const unknown = threadWithHistory("unknown-worker", 1);
  const offline = threadWithHistory("offline-worker", 1);
  const linkedId = EnvironmentId.make("linked-machine");
  const otherId = EnvironmentId.make("other-machine");
  const offlineId = EnvironmentId.make("offline-machine");
  const remoteAgent = (child: FakeThread, environmentId: EnvironmentId) => ({
    ...linkedAgent(parent, child),
    origin: "app_owned" as const,
    childThreadId: null,
    remoteChild: { environmentId, threadId: child.id, label: environmentId },
  });
  const root = {
    ...parent,
    subagents: [
      linkedAgent(parent, local),
      remoteAgent(remote, linkedId),
      remoteAgent(offline, offlineId),
    ],
  };
  const resource = (targetThreadId: ThreadId) => ({
    kind: "thread" as const,
    environmentId: ENVIRONMENT_ID,
    threadId: root.id,
    targetThreadId,
  });
  const result = rs.fn();
  using _workspace = installWorkspace(
    [
      { ...resource(remote.id), targetEnvironmentId: linkedId },
      { ...resource(unknown.id), targetEnvironmentId: linkedId },
      { ...resource(remote.id), targetEnvironmentId: otherId },
      { ...resource(offline.id), targetEnvironmentId: offlineId },
      resource(local.id),
    ],
    result,
  );
  using _environment = installFakeEnvironment([root, local], {
    featurePlugins: [advertisedPlugin],
    peerLinks: true,
  });
  using _links = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({
      links: [linkedId, otherId].map((environmentId) => ({ environmentId, label: environmentId })),
    }),
  );
  const router = await workspaceRouter(root);
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));

  const button = (threadId: ThreadId, target = "locally") =>
    screen.getByRole("button", { name: `Open ${threadId} ${target}`, exact: true });
  const allowed = button(remote.id, linkedId);
  await expect.element(allowed).toHaveAttribute("data-available", "true");
  for (const denied of [
    button(unknown.id, linkedId),
    button(remote.id, otherId),
    button(offline.id, offlineId),
  ]) {
    await expect.element(denied).toHaveAttribute("data-available", "false");
    await denied.click();
  }
  expect(result.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [{ status: "refused", reason: "unavailable" }]),
  );

  const localButton = button(local.id);
  await expect.element(localButton).toHaveAttribute("data-available", "true");
  await localButton.click();
  await expect.element(screen.getByText(`${local.id}: question 0`)).toBeVisible();
  expect(result).toHaveBeenLastCalledWith({ status: "completed" });

  await act(() => openWorkspace(root));
  await allowed.click();
  expect(result).toHaveBeenLastCalledWith({ status: "completed" });
  const rootRef = scopeThreadRef(ENVIRONMENT_ID, root.id);
  expect(
    selectSelectedRightPanelSurface(useRightPanelStore.getState().byThreadKey, rootRef),
  ).toMatchObject({
    kind: "linked-thread",
    viaEnvironmentId: ENVIRONMENT_ID,
    environmentId: linkedId,
    threadId: remote.id,
  });
});

it("shows source a panel opens from its own worktree or a child agent's checkout", async () => {
  await using _viewport = await desktopViewport();
  const digest = "1".repeat(64);
  const sha256 = "2".repeat(64);
  const parent = {
    ...threadWithHistory("source-root", 1),
    worktreePath: "/worktrees/source-root",
  };
  const child = { ...threadWithHistory("source-child", 1), sideChatOf: parent.id };
  const root = { ...parent, subagents: [linkedAgent(parent, child)] };
  const result = rs.fn();
  using _workspace = installWorkspace(
    [
      {
        kind: "file",
        environmentId: ENVIRONMENT_ID,
        threadId: child.id,
        path: "/workspace/render/src/child.ts",
        line: 2,
      },
    ],
    result,
    {
      kind: "workspace",
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      threadId: root.id,
      path: "src/root.ts",
      checkoutDigest: digest,
      sha256,
      line: 2,
    },
  );
  using _environment = installFakeEnvironment([root, child], {
    featurePlugins: [advertisedPlugin],
  });
  using _owner = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
    ({ threadId }: { threadId: ThreadId }) =>
      Effect.succeed({
        thread: {
          id: threadId,
          projectId: PROJECT_ID,
          worktreePath: threadId === root.id ? root.worktreePath : null,
          deletedAt: null,
        },
      }),
  );
  using _file = answerRpc(WS_METHODS.projectsReadFile, (input: ProjectReadFileInput) => {
    const contents = `first\n${input.cwd}\nthird`;
    return Effect.succeed({
      relativePath: input.relativePath,
      contents,
      byteLength: contents.length,
      truncated: false,
      sourceIdentity: { checkoutDigest: digest, sha256 },
    });
  });
  const router = await workspaceRouter(root);
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await using screen = await renderAppRoot(router);
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  await act(() => openWorkspace(root));

  for (const [button, path, cwd] of [
    ["Open source", "src/root.ts", root.worktreePath],
    [`Open ${child.id}`, "src/child.ts", "/workspace/render"],
  ] as const) {
    result.mockClear();
    const opener = screen.getByRole("button", { name: button, exact: true });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: `Read-only · ${path}:2` });
    await expect.element(dialog.getByText(cwd)).toBeVisible();
    await rs.waitFor(() => expect(result).toHaveBeenCalledExactlyOnceWith({ status: "completed" }));
    await pressKeys("{Escape}");
    await expect.element(dialog).not.toBeAttached();
    await expect.element(opener).toBeFocused();
  }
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
  const result = rs.fn();
  using _workspace = installWorkspace([requestResource(sibling)], result);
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
  await expect.element(open).toBeFocused();
  let opened = false;
  using _store = {
    [Symbol.dispose]: useRightPanelStore.subscribe(({ byThreadKey }) => {
      const active = selectSelectedRightPanelSurface(
        byThreadKey,
        scopeThreadRef(ENVIRONMENT_ID, root.id),
      );
      if (opened || active?.kind !== "thread" || active.threadId !== sibling.id) return;
      opened = true;
      publishFakeThread(earlier);
    }),
  };
  using failure = rs.spyOn(toastManager, "add").mockReturnValue("request-refused");
  await pressKeys("{Enter}");
  await rs.waitFor(() =>
    expect(result).toHaveBeenCalledExactlyOnceWith({ status: "refused", reason: "unavailable" }),
  );
  expect(opened).toBe(true);
  await rs.waitFor(() =>
    expect(failure).toHaveBeenCalledWith({ type: "error", title: "Unavailable" }),
  );
  await expect.element(open).toBeFocused();
  await expect.element(screen.getByText("Earlier question")).not.toBeAttached();
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it("keeps a panel's failure inside the panel, and opens it again when asked", async () => {
  await using _viewport = await desktopViewport();
  const root = threadWithHistory("stopping-panel", 1);
  using _environment = installFakeEnvironment([root], { featurePlugins: [advertisedPlugin] });
  let breaks = false;
  let kept: WorkspacePanelProps | undefined;
  const Panel = (props: WorkspacePanelProps) => {
    if (breaks) throw new Error("The panel is gone");
    kept = props;
    return <p>Panel at work</p>;
  };
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  registry.register(release, {
    uiPlugin: { ...release, target: "web", contributions: [{ ...panel, Component: Panel }] },
  });
  using _composition = { [Symbol.dispose]: installUiComposition(registry) };
  openWorkspace(root);
  await using _screen = await renderAppRoot(await workspaceRouter(root));
  await expect.element(page.getByText("Panel at work")).toBeVisible();
  const before = kept!;
  breaks = true;
  await act(() =>
    useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, root.id), "files"),
  );
  await act(() => openWorkspace(root));
  await expect.element(page.getByText(`${panel.title} stopped unexpectedly.`)).toBeVisible();
  // What the plugin kept from before does nothing while it is stopped.
  expect(before.actions.openResource(requestResource(withRequest(root)))).toEqual({
    status: "refused",
    reason: "inactive",
  });
  breaks = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.element(page.getByText("Panel at work")).toBeVisible();
});
