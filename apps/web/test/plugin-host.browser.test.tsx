import { createMemoryHistory } from "@tanstack/react-router";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  TurnItemId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectReadFileInput } from "@t3tools/contracts/project";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import {
  createActivityController,
  WorkspacePanelSurface,
  type WorkspacePanelProps,
  type WorkspaceSourceLocation,
} from "@t3tools/plugin-api/ui";
import type { BrowserUiPluginSelection } from "@t3tools/plugin-api/ui-release";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { setLocale } from "gt-react";
import { use } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

// The app ships Inter for platforms without a system UI font; without it Linux measures DejaVu Sans.
import "@fontsource-variable/inter";
import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import "~/components/files/ReadOnlySourcePreview";
import { readPluginSettingsWorld } from "~/components/plugins/openSiblingPage";
import { pluginPageLink } from "~/components/plugins/pluginPageNavigation";
import {
  pluginSettingsPageLink,
  pluginSettingsSearch,
} from "~/components/plugins/pluginPageSettings";
import { toastManager } from "~/components/ui/toast";
import { composeUiPlugins } from "~/federation/uiPlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentProjects } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  dropConnection,
  holdCatchUp,
  installFakeEnvironment,
  publishFakeThread,
  publishFakeThreads,
  publishFeaturePlugins,
  threadWithHistory,
  type FakeThread,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import type { HostReading } from "./fixtures/plugin-host/probe";
import { installedEntry } from "./pluginHostEntries";
import { act, render } from "./render";
import * as actualComponentsPluginsPluginRequestDialog from "~/components/plugins/PluginRequestDialog" with {
  rstest: "importActual",
};
import * as actualComponentsFilesReadOnlySourcePreview from "~/components/files/ReadOnlySourcePreview" with {
  rstest: "importActual",
};
import * as actualComponentsWorkflowsWorkflowThreadPane from "~/components/workflows/WorkflowThreadPane" with {
  rstest: "importActual",
};
import { pressKeys, accessibleName } from "./browserActions";
import { within } from "@testing-library/dom";

const gates = rs.hoisted(() => ({
  viewer: undefined as Promise<void> | undefined,
  filePane: undefined as Promise<void> | undefined,
  dialogPane: undefined as Promise<void> | undefined,
  sidePane: undefined as Promise<void> | undefined,
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- holds the real viewer's chunk load, which no test can otherwise delay.
rs.mock("~/components/plugins/PluginRequestDialog", () => {
  const module = actualComponentsPluginsPluginRequestDialog;
  return {
    ...module,
    loadRequestThread: async () => {
      await gates.viewer;
      return module.loadRequestThread();
    },
  };
});
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- holds the file viewer's first render, so a later choice can arrive before it.
rs.mock("~/components/files/ReadOnlySourcePreview", () => {
  const module = actualComponentsFilesReadOnlySourcePreview;
  return {
    ...module,
    default: (props: Parameters<typeof module.default>[0]) => {
      if (gates.filePane) use(gates.filePane);
      return <module.default {...props} />;
    },
  };
});
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- holds the dialog's first render, so a later choice can arrive before focus.
rs.mock("~/components/workflows/WorkflowThreadPane", () => {
  const module = actualComponentsWorkflowsWorkflowThreadPane;
  return {
    default: (props: Parameters<typeof module.default>[0]) => {
      if (gates.dialogPane) use(gates.dialogPane);
      return <module.default {...props} />;
    },
  };
});
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- holds the side pane's first render at its header icon, as a slow one does.
rs.mock("~/components/chat/ThreadRelationshipIcon", () => {
  const module = rs.requireActual<typeof import("~/components/chat/ThreadRelationshipIcon")>(
    "~/components/chat/ThreadRelationshipIcon",
  );
  return {
    ...module,
    ThreadRelationshipIcon: (props: Parameters<typeof module.ThreadRelationshipIcon>[0]) => {
      if (gates.sidePane) use(gates.sidePane);
      return <module.ThreadRelationshipIcon {...props} />;
    },
  };
});

const names = ["alpha", "beta"] as const;
const selection: BrowserUiPluginSelection = {
  format: 1,
  plugins: names.map((name) => ({
    enabled: true,
    release: {
      format: 1,
      pluginId: `example/${name}`,
      releaseId: "v1",
      ...uiHostCompatibility,
      contributions: [
        { kind: "navigation.page", localId: "page", title: `${name} page`, order: 0 },
        { kind: "workspace.panel", localId: "panel", title: `${name} panel`, order: 0 },
        {
          kind: "settings.page",
          localId: "settings",
          title: `${name} settings`,
          order: 0,
          fields: [],
        },
        { kind: "view.contribution", localId: "file", surface: "file.preview", order: 0 },
      ],
      artifacts: { web: { entry: installedEntry(name), expose: "./ui" } },
    },
  })),
};
const advertised = names.map((name) => ({
  pluginId: `example/${name}`,
  releaseId: "v1",
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  generation: "active",
  available: true,
  operations: [],
  projectExecutionEvidence: { includeArchived: false },
}));
const other = { id: ProjectId.make("project-other"), title: "Other project" };
const pageId = "example/alpha/page";
const projectDigest = "a".repeat(64);
const worktreeDigest = "d".repeat(64);
const refused = (reason: string) => ({ status: "refused", reason });

function withRequest(
  thread: FakeThread,
  kind: "command" | "user_input",
  name = "request",
): FakeThread {
  const source = thread.items.at(-1)!;
  const request = {
    id: RuntimeRequestId.make(`${thread.id}-${name}`),
    kind,
    nodeId: NodeId.make(`${thread.id}-node`),
    providerTurnId: null,
    nativeRequestRef: null,
    status: "pending",
    responseCapability: { type: "not_resumable", reason: "Provider session ended" },
    createdAt: source.updatedAt,
    resolvedAt: null,
  } satisfies OrchestrationV2RuntimeRequest;
  return {
    ...thread,
    runtimeRequests: [...(thread.runtimeRequests ?? []), request],
    items: [
      ...thread.items,
      {
        ...source,
        id: TurnItemId.make(`${request.id}-approval`),
        nodeId: request.nodeId,
        ordinal: source.ordinal + 1,
        status: "waiting",
        completedAt: null,
        requestId: request.id,
        ...(kind === "command"
          ? { type: "approval_request", requestKind: kind, prompt: `Approve ${thread.id}` }
          : {
              type: "user_input_request",
              questions: [
                {
                  id: "next",
                  header: "Next",
                  question: "What next?",
                  options: [{ label: "Continue", description: "Keep going" }],
                },
              ],
            }),
      } as FakeThread["items"][number],
    ],
  };
}

const grant = (scopes: ReadonlyArray<AuthEnvironmentScope>) => {
  const atom = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const current = AsyncResult.getOrThrow(appAtomRegistry.get(atom));
  appAtomRegistry
    .ensureNode(atom)
    .setInitialValue(AsyncResult.success({ ...current, scopes: [...scopes] }));
};

const archive = (projectId: ProjectId) => {
  const atom = environmentProjects.projectAtom({ environmentId: ENVIRONMENT_ID, projectId });
  appAtomRegistry.ensureNode(atom).setInitialValue({
    ...appAtomRegistry.get(atom)!,
    archivedAt: "2026-02-01T00:00:00.000Z",
  });
};

let foreignThreads = 0;

/** Opens the app on alpha's page, or on a thread whose panel shows alpha. */
async function openHost(
  at: "page" | "thread" = "page",
  requestKind: "command" | "user_input" = "command",
  requestProject: ProjectId = other.id,
  answerable = false,
) {
  await using stack = new AsyncDisposableStack();
  await page.viewport(1360, 900);
  createTestFederationHost();
  globalThis.hostReadings = new Map();
  gates.viewer = undefined;
  gates.filePane = undefined;
  gates.dialogPane = undefined;
  gates.sidePane = undefined;
  const own = threadWithHistory(`own-${foreignThreads + 1}`, 1);
  const initial = withRequest(
    // T3 keeps a thread's details between tests, so each test has its own thread.
    {
      ...threadWithHistory(`foreign-${++foreignThreads}`, 1),
      projectId: requestProject,
    },
    requestKind,
  );
  const asking = answerable ? withRequest(initial, "command", "second") : initial;
  const foreign: FakeThread = answerable
    ? {
        ...asking,
        worktreePath: `/worktrees/${asking.id}`,
        runtimeRequests: asking.runtimeRequests!.map((request) => ({
          ...request,
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make(`${asking.id}-session`),
          },
        })),
      }
    : asking;
  const threads = [own, foreign];
  stack.use(
    installFakeEnvironment(threads, {
      acceptCommands: answerable,
      featurePlugins: advertised,
      extraProjects: [other],
    }),
  );
  const members = { gate: Promise.resolve(), started: 0, answered: 0 };
  const projectOf = (id: ThreadId) =>
    threads.find((thread) => thread.id === id)?.projectId ?? PROJECT_ID;
  stack.use(
    answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
      ({ threadIds }: { threadIds: ReadonlyArray<ThreadId> }) => {
        members.started += 1;
        return Effect.promise(() => members.gate).pipe(
          Effect.tap(() => Effect.sync(() => (members.answered += 1))),
          Effect.as(
            Object.fromEntries(
              threadIds.map((id) => [id, { title: id, projectId: projectOf(id) }]),
            ),
          ),
        );
      },
    ),
  );
  stack.use(
    answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
      ({ threadId }: { threadId: ThreadId }) =>
        Effect.succeed({
          thread: {
            id: threadId,
            projectId: projectOf(threadId),
            worktreePath: threads.find((thread) => thread.id === threadId)?.worktreePath ?? null,
            deletedAt: null,
          },
        }),
    ),
  );
  const reads: Array<{ readonly input: ProjectReadFileInput; readonly answer: () => void }> = [];
  const held = { files: false };
  stack.use(
    answerRpc(WS_METHODS.projectsReadFile, (input: ProjectReadFileInput) => {
      const reply = Promise.withResolvers<void>();
      reads.push({ input, answer: reply.resolve });
      if (!held.files) reply.resolve();
      const contents = `bytes of ${input.cwd}`;
      return Effect.promise(() => reply.promise).pipe(
        Effect.as({
          relativePath: input.relativePath,
          contents,
          byteLength: contents.length,
          truncated: false,
          sourceIdentity: {
            checkoutDigest: input.cwd === foreign.worktreePath ? worktreeDigest : projectDigest,
            sha256: "b".repeat(64),
          },
        }),
        Effect.uninterruptible,
      );
    }),
  );
  // The session outlives each test's environment, so a revoked grant would reach the next one.
  stack.defer(() => grant(AuthStandardClientScopes));
  let installed = await composeUiPlugins(selection);
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  stack.defer(() => installed.dispose());
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const link = (projectId: ProjectId) =>
    pluginPageLink({ id: pageId }, { environmentId: ENVIRONMENT_ID, projectId });
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [
        at === "page"
          ? `/extensions/${pageId}?environmentId=${ENVIRONMENT_ID}&projectId=${PROJECT_ID}`
          : `/${ENVIRONMENT_ID}/${own.id}`,
      ],
    }),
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
  if (at === "thread") {
    const ref = { environmentId: ENVIRONMENT_ID, threadId: own.id };
    await act(() =>
      useRightPanelStore.getState().openPluginPanel(ref, "example/alpha/panel", "alpha panel"),
    );
  }
  const reading = (name: string): HostReading => {
    const value = globalThis.hostReadings?.get(name);
    if (!value) throw new Error(`${name} has not rendered.`);
    return value;
  };
  await rs.waitFor(() => {
    expect(reading("alpha:child").actions).toBeDefined();
    expect(reading("alpha:child").presentation).toBeDefined();
    expect(reading("alpha:nested").navigation?.getSnapshot()).toHaveLength(2);
  }, 10_000);
  const source = (
    projectId: string = other.id,
  ): Extract<WorkspaceSourceLocation, { kind: "workspace" }> => ({
    kind: "workspace",
    environmentId: ENVIRONMENT_ID,
    projectId,
    threadId: projectId === PROJECT_ID ? own.id : foreign.id,
    checkoutDigest: projectId === other.id && foreign.worktreePath ? worktreeDigest : projectDigest,
    path: "src/main.ts",
  });
  const request = (projectId: string = other.id) =>
    ({
      kind: "runtime-request",
      environmentId: ENVIRONMENT_ID,
      projectId,
      threadId: foreign.id,
      requestId: foreign.runtimeRequests![0]!.id,
    }) as const;
  return {
    app: stack.move(),
    screen,
    router,
    link,
    own,
    foreign,
    reads,
    reading,
    source,
    request,
    visits: screen.getByRole("button", { name: /^alpha visits/ }),
    registry: () => installed.registry,
    members,
    holdFiles: () => {
      held.files = true;
    },
    /** Answers the pending approval and asks a question in the same thread. */
    askNext: async (answered: FakeThread) => {
      const next = withRequest({ ...answered, runtimeRequests: [] }, "user_input", "next");
      const requests = [
        { ...answered.runtimeRequests![0]!, status: "resolved" as const },
        ...next.runtimeRequests!,
      ];
      threads.splice(threads.indexOf(answered), 1, { ...next, runtimeRequests: requests });
      await act(() => publishFakeThreads(threads));
      return requests[1]!.id;
    },
    disable: () => installed.dispose(),
    reload: async () => {
      installed = await composeUiPlugins(selection);
    },
  };
}

const threadStatus = (threadId: ThreadId) =>
  appAtomRegistry.get(
    environmentThreadDetails.statusAtom({ environmentId: ENVIRONMENT_ID, threadId }),
  );

const requestSelector = '[data-runtime-request-id^="foreign-"]';

it("gives nested components and a nested remote the hooks of the surface that contains them", async () => {
  const host = await openHost();
  await using _app = host.app;
  const nested = host.reading("alpha:nested");
  const child = host.reading("alpha:child");
  expect(nested.scope).toEqual({ environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID });
  expect(nested.navigation!.getSnapshot()).toMatchObject([
    { projectId: other.id },
    { projectId: PROJECT_ID },
  ]);
  // The child was built separately and imports T3's own remote, yet reads the same instance.
  expect(child.scope).toBe(nested.scope);
  expect(child.navigation).toBe(nested.navigation);
  expect(child.presentation).toBe(nested.presentation);

  await host.visits.click();
  await act(() => nested.navigation!.openProject(other.id, pageId));
  await expect.element(host.screen.getByText(`alpha child of ${other.id}`)).toBeVisible();
  // The page stayed mounted, and every hook below it moved to the new project.
  await expect.element(host.visits).toContainText("alpha visits 1");
  const moved = host.reading("alpha:child");
  expect(moved.scope.projectId).toBe(other.id);
  expect(moved.navigation).not.toBe(child.navigation);
  expect(moved.presentation).toBe(child.presentation);
});

it("opens another project's file over the page and returns focus to the control", async () => {
  const host = await openHost();
  await using _app = host.app;
  await host.visits.click();
  const { actions } = host.reading("alpha:child");
  await expect(actions!.openSource!(host.source())).resolves.toEqual({ status: "completed" });
  const dialog = page.getByRole("dialog", { name: `Read-only · src/main.ts · ${other.title}` });
  await expect.element(dialog).toBeVisible();
  expect(host.reads.map(({ input }) => input.cwd)).toEqual([`/workspace/${other.title}`]);
  await pressKeys("{Escape}");
  await expect.element(dialog).not.toBeAttached();
  await expect.element(host.visits).toBeFocused();
  await expect.element(host.visits).toContainText("alpha visits 1");
});

it("opens another project's request over the page and returns focus to the control", async () => {
  const host = await openHost();
  await using _app = host.app;
  await host.visits.click();
  const path = host.router.history.location.href;
  const { actions } = host.reading("alpha:child");
  await expect(actions!.openRuntimeRequest(host.request())).resolves.toEqual({
    status: "completed",
  });
  const dialog = page.getByRole("dialog", {
    name: `${host.foreign.title} · ${other.title}`,
    exact: true,
  });
  await expect.element(dialog).toBeVisible();
  expect(
    within(document.body)
      .getByRole("dialog", { name: accessibleName(`${host.foreign.title} · ${other.title}`, true) })
      .querySelector(requestSelector),
  ).toBe(document.activeElement);
  expect(host.router.history.location.href).toBe(path);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(dialog).not.toBeAttached();
  await expect.element(host.visits).toBeFocused();
  await expect.element(host.visits).toContainText("alpha visits 1");
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it("sends only the user's approval to its owner, then opens the exact source from the same page", async () => {
  const host = await openHost("page", "command", other.id, true);
  await using _app = host.app;
  await host.visits.click();
  const path = host.router.history.location.href;
  const responses = () =>
    dispatchedCommands().filter((command) => command.type === "runtime-request.respond");
  const { actions } = host.reading("alpha:child");
  const first = host.request();
  const resource = { ...first, requestId: host.foreign.runtimeRequests![1]!.id };
  await expect(actions!.openRuntimeRequest(resource)).resolves.toEqual({ status: "completed" });
  const dialog = page.getByRole("dialog", {
    name: `${host.foreign.title} · ${other.title}`,
    exact: true,
  });
  const row = (id: RuntimeRequestId) => dialog.locator(`[data-runtime-request-id="${id}"]`);
  const approval = row(resource.requestId);
  await expect.element(approval).toBeFocused();
  const approve = approval.getByRole("button", { name: "Approve", exact: true });
  await expect.element(approve).toBeEnabled();
  expect(responses()).toEqual([]);

  // Reading a request never implies answering it.
  await act(() =>
    grant(AuthStandardClientScopes.filter((scope) => scope !== AuthOrchestrationOperateScope)),
  );
  await expect.element(approve).toBeDisabled();
  await act(() => grant(AuthStandardClientScopes));
  await expect.element(approve).toBeEnabled();
  await approve.click();
  await rs.waitFor(() => expect(responses()).toHaveLength(1));
  const response = responses()[0]!;
  expect(response).toMatchObject({
    threadId: host.foreign.id,
    requestId: resource.requestId,
    decision: "accept",
  });

  const answeredAt = DateTime.makeUnsafe("2026-03-17T19:13:00.000Z");
  await act(() =>
    publishFakeThread({
      ...host.foreign,
      runtimeRequests: host.foreign.runtimeRequests!.map((request) =>
        request.id === response.requestId
          ? {
              ...request,
              status: "resolved",
              resolvedAt: answeredAt,
              decision: response.decision,
            }
          : request,
      ),
      items: host.foreign.items.map((item) =>
        item.type === "approval_request" && item.requestId === response.requestId
          ? { ...item, status: "completed", completedAt: answeredAt, updatedAt: answeredAt }
          : item,
      ),
    }),
  );
  await expect.element(approval).not.toBeAttached();
  await expect
    .element(row(first.requestId).getByRole("button", { name: "Approve", exact: true }))
    .toBeEnabled();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(dialog).not.toBeAttached();
  await expect.element(host.visits).toBeFocused();
  await expect(actions!.openRuntimeRequest(resource)).resolves.toEqual(refused("unavailable"));

  const cited = { ...host.source(), line: 1, sha256: "b".repeat(64) };
  await expect(actions!.openSource!({ ...cited, checkoutDigest: projectDigest })).resolves.toEqual(
    refused("source-changed"),
  );
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  await expect(actions!.openSource!({ ...cited, sha256: "c".repeat(64) })).resolves.toEqual(
    refused("source-changed"),
  );
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  await expect(actions!.openSource!(cited)).resolves.toEqual({ status: "completed" });
  const fileName = `Read-only · src/main.ts:1 · ${other.title}`;
  const file = page.getByRole("dialog", { name: fileName, exact: true });
  await expect.element(file).toBeVisible();
  await expect.element(file).toContainText(`bytes of ${host.foreign.worktreePath}`);
  await rs.waitFor(() =>
    expect(
      within(document.body)
        .getByRole("dialog", { name: accessibleName(fileName, true) })
        .contains(document.activeElement),
    ).toBe(true),
  );
  expect(
    host.reads.map(({ input }) => input).filter(({ relativePath }) => relativePath === cited.path),
  ).toEqual(
    Array.from({ length: 3 }, () => ({
      cwd: host.foreign.worktreePath,
      relativePath: cited.path,
      includeSourceIdentity: true,
    })),
  );
  await pressKeys("{Escape}");
  await expect.element(file).not.toBeAttached();
  await expect.element(host.visits).toBeFocused();
  await expect.element(host.visits).toContainText("alpha visits 1");
  expect(host.router.history.location.href).toBe(path);
  expect(responses()).toHaveLength(1);
});

it("opens another project's question over the page", async () => {
  const host = await openHost("page", "user_input");
  await using _app = host.app;
  await host.visits.click();
  const { actions } = host.reading("alpha:child");
  await expect(actions!.openRuntimeRequest(host.request())).resolves.toEqual({
    status: "completed",
  });
  expect(document.activeElement?.getAttribute("data-runtime-request-id")).toBe(
    host.foreign.runtimeRequests![0]!.id,
  );
  expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();
});

it.for([
  ["page", "other"],
  ["page", "own"],
  ["thread", "other"],
  ["thread", "own"],
] as const)(
  "opens a new request from a %s after the %s project's thread was viewed",
  async ([at, project]) => {
    // T3 keeps the closed thread's details, still marked live, without the new request.
    const host = await openHost(at, "command", project === "own" ? PROJECT_ID : other.id);
    await using _app = host.app;
    const open = async (requestId: RuntimeRequestId) => {
      const { actions } = host.reading("alpha:child");
      await expect(
        actions!.openRuntimeRequest({
          ...host.request(host.foreign.projectId),
          requestId,
        }),
      ).resolves.toEqual({ status: "completed" });
      expect(document.activeElement?.getAttribute("data-runtime-request-id")).toBe(requestId);
    };
    await open(host.foreign.runtimeRequests![0]!.id);
    if (at === "thread") {
      const ref = { environmentId: ENVIRONMENT_ID, threadId: host.own.id };
      await act(() =>
        useRightPanelStore.getState().openPluginPanel(ref, "example/alpha/panel", "alpha panel"),
      );
    } else if (project === "own") await act(() => host.router.history.back());
    else await pressKeys("{Escape}");
    await rs.waitFor(() => expect(document.querySelector(requestSelector)).toBeNull());
    await rs.waitFor(() => expect(host.reading("alpha:child").actions).toBeDefined());
    const next = await host.askNext(host.foreign);
    await open(next);
  },
);

it.for(["page", "thread"] as const)(
  "waits while the thread of a pending request from a %s catches up",
  async (at) => {
    const host = await openHost(at);
    await using _app = host.app;
    const { actions } = host.reading("alpha:child");
    await expect(actions!.openRuntimeRequest(host.request())).resolves.toEqual({
      status: "completed",
    });
    if (at === "page") await pressKeys("{Escape}");
    else {
      const ref = { environmentId: ENVIRONMENT_ID, threadId: host.own.id };
      await act(() =>
        useRightPanelStore.getState().openPluginPanel(ref, "example/alpha/panel", "alpha panel"),
      );
    }
    await rs.waitFor(() => expect(document.querySelector(requestSelector)).toBeNull());
    await rs.waitFor(() => expect(host.reading("alpha:child").actions).toBeDefined());

    using catchUp = holdCatchUp(host.foreign.id);
    // The last project check returns only after the first missed updates.
    const firstCheck = Promise.withResolvers<void>();
    const lastCheck = Promise.withResolvers<void>();
    host.members.gate = firstCheck.promise;
    const before = host.members.started;
    const opening = host.reading("alpha:child").actions!.openRuntimeRequest(host.request());
    await rs.waitFor(() => expect(host.members.started).toBe(before + 1));
    host.members.gate = lastCheck.promise;
    firstCheck.resolve();
    await rs.waitFor(() => expect(host.members.started).toBe(before + 2));
    await rs.waitFor(() => expect(threadStatus(host.foreign.id)).toBe("synchronizing"));
    lastCheck.resolve();
    await rs.waitFor(() => expect(host.members.answered).toBe(host.members.started));
    await act(async () => {});
    catchUp.finish();
    await expect(opening).resolves.toEqual({ status: "completed" });
    expect(document.activeElement?.getAttribute("data-runtime-request-id")).toBe(
      host.foreign.runtimeRequests![0]!.id,
    );
  },
);

it("keeps a panel's projects and requests while its own thread catches up", async () => {
  const host = await openHost("thread");
  await using _app = host.app;
  await act(() => host.router.navigate(host.link(PROJECT_ID)));
  await expect.element(host.visits).toBeVisible();
  using _catchUp = holdCatchUp(host.own.id);
  globalThis.hostReadings!.clear();
  await act(() => host.router.history.back());
  await rs.waitFor(() => expect(threadStatus(host.own.id)).toBe("synchronizing"));
  await rs.waitFor(() => expect(host.reading("alpha:child").actions).toBeDefined());
  const { actions, navigation } = host.reading("alpha:child");
  expect(navigation!.getSnapshot()).toHaveLength(2);
  expect(globalThis.hostPanel!.actions.canOpenResource!(host.request())).toBe(true);
  await expect(actions!.openRuntimeRequest(host.request())).resolves.toEqual({
    status: "completed",
  });
});

it("waits for a new request in the panel's own live thread", async () => {
  const host = await openHost("thread");
  await using _app = host.app;
  const { canOpenResource } = globalThis.hostPanel!.actions;
  const asking = withRequest(host.own, "command", `next-${host.foreign.id}`);
  const resource = {
    ...host.request(PROJECT_ID),
    threadId: host.own.id,
    requestId: asking.runtimeRequests![0]!.id,
  };
  await rs.waitFor(() => expect(canOpenResource!(resource)).toBe(true));
  const opening = host.reading("alpha:child").actions!.openRuntimeRequest(resource);
  await rs.waitFor(() => expect(host.members.started).toBeGreaterThan(0));
  await act(() => publishFakeThread(asking));
  await expect(opening).resolves.toEqual({ status: "completed" });
  await act(() =>
    publishFakeThread({
      ...asking,
      runtimeRequests: [{ ...asking.runtimeRequests![0]!, status: "resolved" }],
    }),
  );
  expect(canOpenResource!(resource)).toBe(false);
});

it.for(["typing", "unfocusable"] as const)(
  "keeps a page request open without focus when the user is %s",
  async (reason) => {
    const host = await openHost();
    await using _app = host.app;
    const field = document.body.appendChild(document.createElement("textarea"));
    using _field = { [Symbol.dispose]: () => field.remove() };
    const membership = Promise.withResolvers<void>();
    host.members.gate = membership.promise;
    const opening = host.reading("alpha:child").actions!.openRuntimeRequest(host.request());
    await rs.waitFor(() => expect(host.members.started).toBeGreaterThan(0));
    using focus = rs.spyOn(HTMLElement.prototype, "focus");
    if (reason === "typing") {
      field.focus();
      await pressKeys("half a ");
    } else {
      // As when the page moves focus back each time the request takes it.
      focus.mockImplementation(() => undefined);
    }
    membership.resolve();
    await expect(opening).resolves.toEqual({ status: "completed", returnFocus: false });
    await rs.waitFor(() =>
      expect(document.querySelector(`[role="dialog"] ${requestSelector}`)).not.toBeNull(),
    );
    if (reason === "typing") {
      await pressKeys("sentence");
      expect(field.value).toBe("half a sentence");
    }
  },
);

it("opens its own and another project's file, and another's request, from a panel", async () => {
  const host = await openHost("thread");
  await using _app = host.app;
  await host.visits.click();
  const { actions } = host.reading("alpha:child");
  // The conversation shows its own files itself. Another project's open over the panel.
  await expect(
    actions!.openSource!({ ...host.source(PROJECT_ID), line: 1, sha256: "b".repeat(64) }),
  ).resolves.toEqual({ status: "completed" });
  const ownFile = page.getByRole("dialog", { name: "Read-only · src/main.ts:1", exact: true });
  await expect.element(ownFile).toBeVisible();
  await pressKeys("{Escape}");
  await expect.element(ownFile).not.toBeAttached();
  await expect.element(host.visits).toBeFocused();
  await expect(actions!.openSource!(host.source("unlisted"))).resolves.toEqual(
    refused("scope-mismatch"),
  );
  await expect(actions!.openRuntimeRequest(host.request("unlisted"))).resolves.toEqual(
    refused("scope-mismatch"),
  );
  await expect(actions!.openSource!(host.source())).resolves.toEqual({ status: "completed" });
  const dialog = page.getByRole("dialog", { name: `Read-only · src/main.ts · ${other.title}` });
  await expect.element(dialog).toBeVisible();
  await pressKeys("{Escape}");
  await expect.element(host.visits).toBeFocused();
  await expect.element(host.visits).toContainText("alpha visits 1");

  await expect(actions!.openRuntimeRequest(host.request())).resolves.toEqual({
    status: "completed",
  });
  const pane = document.querySelector(`[data-side-chat-pane="${host.foreign.id}"]`);
  expect(pane?.querySelector(requestSelector)).toBe(document.activeElement);
  // Both places that name the thread say whose approval this is.
  const title = `${host.foreign.title} · ${other.title}`;
  expect(pane?.querySelector("h2")?.textContent).toBe(title);
  const tab = host.screen.getByRole("button", { name: title, exact: true });
  await expect.element(tab).toBeVisible();
  // Neither name is cut off while the tab has room to grow.
  await document.fonts.ready;
  for (const name of within(host.screen.container)
    .getByRole("button", { name: accessibleName(title, true) })
    .querySelectorAll("bdi"))
    expect(name.scrollWidth).toBe(name.clientWidth);
  expect(host.router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${host.own.id}`);
});

it.for(["page", "thread"] as const)(
  "ends a request lookup from a %s when the other project goes away",
  async (at) => {
    const host = await openHost(at);
    await using _app = host.app;
    const membership = Promise.withResolvers<void>();
    host.members.gate = membership.promise;
    const pending = host.reading("alpha:nested").actions!.openRuntimeRequest(host.request());
    await rs.waitFor(() => expect(host.members.started).toBeGreaterThan(0));
    await act(() => archive(other.id));
    membership.resolve();
    // Refused before the owner's thread was opened, so nothing had to be taken back.
    await expect(pending).resolves.toEqual(refused("inactive"));
    expect(document.querySelector(`[data-side-chat-pane="${host.foreign.id}"]`)).toBeNull();
  },
);

it("offers a panel only requests of projects listed for navigation", async () => {
  const host = await openHost("thread");
  await using _app = host.app;
  const { canOpenResource } = globalThis.hostPanel!.actions;
  await rs.waitFor(() => expect(canOpenResource!(host.request())).toBe(true));
  expect(canOpenResource!(host.request("unlisted"))).toBe(false);
  await act(() => archive(other.id));
  expect(canOpenResource!(host.request())).toBe(false);
});

it("gives a settings page the scope hook and no project actions", async () => {
  const host = await openHost();
  await using _app = host.app;
  const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID };
  const search = pluginSettingsSearch(scope, readPluginSettingsWorld())!;
  globalThis.hostReadings!.clear();
  await act(() =>
    host.router.navigate(pluginSettingsPageLink({ id: "example/alpha/settings" }, search)),
  );
  await rs.waitFor(() => expect(host.reading("alpha:child")).toBeDefined());
  for (const name of ["alpha:nested", "alpha:child"])
    expect(host.reading(name)).toEqual({
      scope,
      navigation: undefined,
      actions: undefined,
      presentation: undefined,
    });
});

it("lets a later choice replace a request whose viewer is still loading", async () => {
  const host = await openHost();
  await using _app = host.app;
  const viewer = Promise.withResolvers<void>();
  gates.viewer = viewer.promise;
  const { actions } = host.reading("alpha:child");
  const earlier = actions!.openRuntimeRequest(host.request());
  await expect(actions!.openSource!(host.source(PROJECT_ID))).resolves.toEqual({
    status: "completed",
  });
  viewer.resolve();
  await expect(earlier).resolves.toEqual(refused("inactive"));
  expect(document.querySelector(requestSelector)).toBeNull();
  // The page's own file needs no project name.
  await expect
    .element(page.getByRole("dialog", { name: "Read-only · src/main.ts", exact: true }))
    .toBeVisible();
});

it("closes a request that a later choice replaced before it took focus", async () => {
  const host = await openHost();
  await using _app = host.app;
  const pane = Promise.withResolvers<void>();
  gates.dialogPane = pane.promise;
  const { actions } = host.reading("alpha:child");
  const earlier = actions!.openRuntimeRequest(host.request());
  await rs.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  const later = actions!.openSource!(host.source());
  await expect(earlier).resolves.toEqual(refused("inactive"));
  pane.resolve();
  await expect(later).resolves.toEqual({ status: "completed" });
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(document.querySelector(requestSelector)).toBeNull();
});

it("closes a file that a later request replaced before it appeared", async () => {
  const host = await openHost();
  await using _app = host.app;
  const pane = Promise.withResolvers<void>();
  gates.filePane = pane.promise;
  const { actions } = host.reading("alpha:child");
  const earlier = actions!.openSource!(host.source());
  await rs.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  const later = actions!.openRuntimeRequest(host.request());
  await expect(earlier).resolves.toEqual(refused("inactive"));
  pane.resolve();
  await expect(later).resolves.toEqual({ status: "completed" });
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
});

it.for(["page", "thread"] as const)(
  "lets a request from a %s replace a file still being read, and a file replace a request lookup",
  async (at) => {
    const host = await openHost(at);
    await using _app = host.app;
    const { actions } = host.reading("alpha:child");
    const membership = Promise.withResolvers<void>();
    host.members.gate = membership.promise;
    const request = actions!.openRuntimeRequest(host.request());
    await rs.waitFor(() => expect(host.members.started).toBeGreaterThan(0));
    await expect(actions!.openSource!(host.source())).resolves.toEqual({ status: "completed" });
    membership.resolve();
    await expect(request).resolves.toEqual(refused("inactive"));
    expect(document.querySelector(requestSelector)).toBeNull();
    await pressKeys("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeAttached();

    host.holdFiles();
    const before = host.reads.length;
    const file = actions!.openSource!(host.source());
    await rs.waitFor(() => expect(host.reads).toHaveLength(before + 1));
    const later = actions!.openRuntimeRequest(host.request());
    host.reads[before]!.answer();
    await expect(file).resolves.toEqual(refused("inactive"));
    await expect(later).resolves.toEqual({ status: "completed" });
    expect(document.querySelector(requestSelector)).toBe(document.activeElement);
  },
);

it("starts a panel request's focus time once its side chat is on screen", async () => {
  const host = await openHost("thread");
  await using _app = host.app;
  const pane = Promise.withResolvers<void>();
  gates.sidePane = pane.promise;
  const opening = host.reading("alpha:child").actions!.openRuntimeRequest(host.request());
  const ref = { environmentId: ENVIRONMENT_ID, threadId: host.own.id };
  await rs.waitFor(() =>
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref)?.kind,
    ).toBe("thread"),
  );
  const now = performance.now.bind(performance);
  using _clock = rs.spyOn(performance, "now").mockImplementation(() => now() + 5_000);
  pane.resolve();
  await expect(opening).resolves.toEqual({ status: "completed" });
  expect(document.querySelector(requestSelector)).toBe(document.activeElement);
});

it("leaves focus with someone who types while a panel request is looked up", async () => {
  const host = await openHost("thread");
  await using _app = host.app;
  const membership = Promise.withResolvers<void>();
  host.members.gate = membership.promise;
  const opening = host.reading("alpha:child").actions!.openRuntimeRequest(host.request());
  await rs.waitFor(() => expect(host.members.started).toBeGreaterThan(0));
  const composer = document.querySelector<HTMLElement>(
    '[data-workspace-area="composer"] [contenteditable="true"]',
  )!;
  composer.focus();
  await pressKeys("half a ");
  membership.resolve();
  await expect(opening).resolves.toEqual({ status: "completed", returnFocus: false });
  await rs.waitFor(() =>
    expect(
      document.querySelector(`[data-side-chat-pane="${host.foreign.id}"] ${requestSelector}`),
    ).not.toBeNull(),
  );
  await pressKeys("sentence");
  expect(document.activeElement).toBe(composer);
  expect(composer.textContent).toBe("half a sentence");
});

it("ends a panel request quietly when another tab is chosen while its side chat loads", async () => {
  const host = await openHost("thread");
  await using _app = host.app;
  using toast = rs.spyOn(toastManager, "add");
  const pane = Promise.withResolvers<void>();
  gates.sidePane = pane.promise;
  const opening = host.reading("alpha:child").actions!.openRuntimeRequest(host.request());
  const ref = { environmentId: ENVIRONMENT_ID, threadId: host.own.id };
  const active = () =>
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref);
  await rs.waitFor(() => expect(active()?.kind).toBe("thread"));
  await act(() =>
    useRightPanelStore.getState().openPluginPanel(ref, "example/beta/panel", "beta panel"),
  );
  await expect(opening).resolves.toEqual(refused("inactive"));
  pane.resolve();
  expect(toast).not.toHaveBeenCalled();
  expect(active()?.kind).toBe("plugin-panel");
});

it("refuses a project outside the current navigation snapshot without reading anything", async () => {
  const host = await openHost();
  await using _app = host.app;
  const { actions } = host.reading("alpha:nested");
  await expect(actions!.openSource!(host.source("unlisted"))).resolves.toEqual(
    refused("scope-mismatch"),
  );
  await expect(actions!.openRuntimeRequest(host.request("unlisted"))).resolves.toEqual(
    refused("scope-mismatch"),
  );
  // A listed project does not vouch for a thread of another one.
  await expect(actions!.openSource!({ ...host.source(), threadId: host.own.id })).resolves.toEqual(
    refused("scope-mismatch"),
  );
  await expect(
    actions!.openRuntimeRequest({ ...host.request(), threadId: host.own.id }),
  ).resolves.toEqual(refused("unavailable"));
  await act(() => archive(other.id));
  await expect(actions!.openSource!(host.source())).resolves.toMatchObject({ status: "refused" });
  await expect(actions!.openRuntimeRequest(host.request())).resolves.toMatchObject({
    status: "refused",
  });
  expect(host.reads).toEqual([]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it.for([
  "disable",
  "reload",
  "generation",
  "permission",
  "session",
  "own project",
  "other project",
  "travel",
] as const)("ends saved hooks and an action in flight on %s", async (interruption) => {
  const host = await openHost();
  await using _app = host.app;
  host.holdFiles();
  const saved = host.reading("alpha:child");
  const pending = saved.actions!.openSource!(host.source());
  await rs.waitFor(() => expect(host.reads).toHaveLength(1));
  await act(async () => {
    if (interruption === "disable") host.disable();
    if (interruption === "reload") await host.reload();
    if (interruption === "generation")
      publishFeaturePlugins(advertised.map((plugin) => ({ ...plugin, generation: "next" })));
    if (interruption === "permission")
      grant(AuthStandardClientScopes.filter((scope) => scope !== AuthOrchestrationReadScope));
    if (interruption === "session")
      dropConnection(new ConnectionTransientError({ reason: "network", detail: "Dropped" }));
    if (interruption === "own project") archive(PROJECT_ID);
    if (interruption === "other project") archive(other.id);
    if (interruption === "travel") await host.router.navigate(host.link(other.id));
  });
  host.reads[0]!.answer();
  await expect(pending).resolves.toMatchObject({ status: "refused" });
  await expect(saved.actions!.openSource!(host.source())).resolves.toMatchObject({
    status: "refused",
  });
  await expect(saved.actions!.openRuntimeRequest(host.request())).resolves.toMatchObject({
    status: "refused",
  });
  await expect(saved.navigation!.openProject(other.id, pageId)).resolves.toMatchObject({
    status: "refused",
  });
  if (interruption !== "other project") expect(saved.navigation!.getSnapshot()).toEqual([]);
  expect(host.reads).toHaveLength(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it.for(["file", "request"] as const)(
  "closes another project's open %s when that project goes away",
  async (kind) => {
    const host = await openHost();
    await using _app = host.app;
    const { actions } = host.reading("alpha:nested");
    await expect(
      kind === "file"
        ? actions!.openSource!({ ...host.source(), line: 1, sha256: "b".repeat(64) })
        : actions!.openRuntimeRequest(host.request()),
    ).resolves.toEqual({ status: "completed" });
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await act(() => archive(other.id));
    await expect.element(page.getByRole("dialog")).not.toBeAttached();
    await expect.element(host.visits).toBeVisible();
  },
);

it.for(["file", "request"] as const)(
  "closes another project's open %s when a retained page changes project",
  async (kind) => {
    const host = await openHost();
    await using _app = host.app;
    const { actions } = host.reading("alpha:nested");
    await expect(
      kind === "file"
        ? actions!.openSource!(host.source())
        : actions!.openRuntimeRequest(host.request()),
    ).resolves.toEqual({ status: "completed" });
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await act(() => host.router.navigate(host.link(other.id)));
    await expect.element(page.getByRole("dialog")).not.toBeAttached();
    await expect.element(host.visits).toBeVisible();
  },
);

it("keeps a panel's scope from another plugin's view inside it", async () => {
  const host = await openHost("thread");
  await using _app = host.app;
  using _silenced = rs.spyOn(console, "error").mockImplementation(() => {});
  await host.screen.getByRole("button", { name: "alpha view file" }).click();
  await rs.waitFor(() =>
    expect(host.registry().getSnapshot().diagnostics).toContainEqual(
      expect.objectContaining({
        contributionId: "example/beta/file",
        stage: "render",
        message: "usePluginScope must be called inside a plugin page, settings page or panel.",
      }),
    ),
  );
  expect(globalThis.hostReadings?.has("beta view:nested")).toBe(false);
  await expect.element(host.visits).toBeVisible();
});

it("gives two plugins on screen their own scope and actions", async () => {
  createTestFederationHost();
  globalThis.hostReadings = new Map();
  const { registry, dispose } = await composeUiPlugins(selection);
  using _plugins = { [Symbol.dispose]: dispose };
  const opened: string[] = [];
  const panelProps = (name: string): WorkspacePanelProps => {
    const scope = { environmentId: "env", projectId: `${name}-project`, threadId: name };
    return {
      scope,
      presentation: { name },
      activity: createActivityController({
        scope,
        status: "live",
        sequence: 0,
        actors: [],
        entries: [],
        truncated: false,
      }).controller,
      parts: { ResourceView: () => null, ActionButton: () => null },
      labels: {} as WorkspacePanelProps["labels"],
      actions: {
        attachObservation: () => ({ status: "failed" }),
        openResource: () => {
          opened.push(name);
          return { status: "completed" };
        },
      },
    };
  };
  await using _screen = await render(
    names.map((name) => (
      <WorkspacePanelSurface
        key={name}
        registry={registry}
        contributionId={`example/${name}/panel`}
        panelProps={panelProps(name)}
      />
    )),
  );
  const read = (name: string) => globalThis.hostReadings!.get(name)!;
  await rs.waitFor(() => expect(read("alpha:child")).toBeDefined(), 10_000);
  expect(read("alpha:child").scope.projectId).toBe("alpha-project");
  expect(read("alpha:nested").scope.projectId).toBe("alpha-project");
  expect(read("beta:nested").scope.projectId).toBe("beta-project");
  expect(read("beta:nested").presentation).toEqual({ name: "beta" });
  const request = {
    kind: "runtime-request",
    environmentId: "env",
    threadId: "t",
    requestId: "r",
  } as const;
  const [alpha, beta] = [read("alpha:child").actions!, read("beta:nested").actions!];
  await alpha.openRuntimeRequest(request);
  await beta.openRuntimeRequest(request);
  expect(opened).toEqual(["alpha", "beta"]);
  await act(dispose);
  await expect(alpha.openRuntimeRequest(request)).resolves.toEqual(refused("inactive"));
  expect(opened).toEqual(["alpha", "beta"]);
});

it("shares the host router and locale with an independently emitted remote", async () => {
  const host = createTestFederationHost();
  host.registerRemotes([
    {
      name: "example_context",
      entry: new URL("/federation/installed/context/mf-manifest.json", window.location.origin).href,
    },
  ]);
  const remote =
    await host.loadRemote<typeof import("./fixtures/plugin-host/context")>("example_context/probe");
  if (!remote) throw new Error("Missing context remote");
  await using screen = await render(<remote.ContextProbe />, { locale: "en" });
  const readout = screen.getByTestId("plugin-context");
  await expect.element(readout).toContainText("· en");
  await screen.getByRole("link", { name: "Open plugin target" }).click();
  await expect.element(readout).toContainText("from-plugin · en");
  expect(screen.router?.history.location.href).toBe("/#from-plugin");
  try {
    await act(() => setLocale("de"));
    await expect.element(readout).toContainText("from-plugin · de");
  } finally {
    await act(() => setLocale("en"));
  }
});
