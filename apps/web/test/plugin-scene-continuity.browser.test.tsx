import { createMemoryHistory } from "@tanstack/react-router";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { PluginOperationInput } from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import {
  usePluginActions,
  usePluginProjectNavigation,
  type PluginActions,
  type PluginPageProps,
  type PluginProjectNavigation,
  type WorkspacePanelProps,
} from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { use, useEffect, useState } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { pluginPageLink } from "~/components/plugins/pluginPageNavigation";
import { installUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentProjects } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { closeThreadPopout, openThreadPopout } from "~/threadPopoutStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  publishFeaturePlugins,
  threadWithHistory,
} from "./fakeEnvironment";
import { act, render } from "./render";

const world = { kind: "navigation.page", localId: "world", title: "World", order: 0 } as const;
const pane = { kind: "workspace.panel", localId: "pane", title: "World pane", order: 0 } as const;
const release = {
  format: 1,
  pluginId: "example/world",
  releaseId: "v1",
  ...uiHostCompatibility,
  contributions: [world, pane],
  artifacts: { web: { entry: "/plugin/mf-manifest.json", expose: "./ui" } },
} as const;
const pageId = `${release.pluginId}/${world.localId}`;
const paneId = `${release.pluginId}/${pane.localId}`;
const declaration = { localId: "survey", scope: "project", access: "read", version: "1" } as const;
const survey = defineFeatureOperation({
  ...declaration,
  input: Schema.String,
  output: Schema.String,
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
const other = { id: ProjectId.make("project-other"), title: "Other project" };
const projectScope = (projectId: string) =>
  ({ type: "project", environmentId: ENVIRONMENT_ID, projectId }) as const;
const link = (projectId: ProjectId) =>
  pluginPageLink({ id: pageId }, { environmentId: ENVIRONMENT_ID, projectId });

interface Render {
  readonly props: PluginPageProps;
  readonly client: FeatureClient;
  readonly actions: PluginActions | undefined;
  readonly navigation: PluginProjectNavigation | undefined;
  /** Whether the client under test could still read when this render ran. */
  readonly heldAvailable: boolean | undefined;
}

async function openWorld(
  options: {
    retain?: true;
    thread?: true;
    failIn?: string;
    suspendIn?: { readonly projectId: string; readonly until: Promise<void> };
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  await page.viewport(1360, 900);
  const thread = threadWithHistory("continuity", 1);
  stack.use(installFakeEnvironment([thread], { featurePlugins: [plugin], extraProjects: [other] }));
  const reads: Array<{ readonly input: PluginOperationInput; answer: (value: string) => void }> =
    [];
  stack.use(
    // Uninterruptible, so an answer can still arrive after its reader was revoked.
    answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
      const reply = Promise.withResolvers<string>();
      reads.push({ input, answer: reply.resolve });
      return Effect.promise(() => reply.promise).pipe(
        Effect.map((value) => ({ requestId: input.requestId, value })),
        Effect.uninterruptible,
      );
    }),
  );
  // The session outlives each test's environment, so a revoked grant would reach the next one.
  stack.defer(() => grant(AuthStandardClientScopes));
  const renders: Render[] = [];
  const panels: WorkspacePanelProps[] = [];
  const mounts = { opened: 0, closed: 0 };
  const held: { client?: FeatureClient; projectId?: string } = {};
  const heldAvailable = () =>
    held.client && held.projectId
      ? held.client.availability(plugin, survey, projectScope(held.projectId)).available
      : undefined;
  function World(props: PluginPageProps) {
    const client = useFeatureClient();
    const [entered, setEntered] = useState(false);
    const actions = usePluginActions();
    const navigation = usePluginProjectNavigation();
    renders.push({ props, client, actions, navigation, heldAvailable: heldAvailable() });
    useEffect(() => {
      mounts.opened += 1;
      return () => {
        mounts.closed += 1;
      };
    }, []);
    if (options.suspendIn && options.suspendIn.projectId === props.scope.projectId)
      use(options.suspendIn.until);
    if (options.failIn === props.scope.projectId) throw new Error("The scene failed.");
    return (
      <button type="button" aria-pressed={entered} onClick={() => setEntered(true)}>
        World of {props.scope.projectId}
      </button>
    );
  }
  function Pane(props: WorkspacePanelProps) {
    panels.push(props);
    return <p>World pane</p>;
  }
  const install = () => {
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: true, release }],
    });
    registry.register(release, {
      uiPlugin: {
        ...release,
        target: "web",
        contributions: [
          {
            ...world,
            ...(options.retain && { retainAcrossProjects: true }),
            Component: World,
          },
          { ...pane, Component: Pane },
        ],
      },
    });
    return installUiComposition(registry);
  };
  let uninstall = install();
  stack.defer(() => uninstall());
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const threadPath = `/${ENVIRONMENT_ID}/${thread.id}`;
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [
        options.thread
          ? threadPath
          : `/extensions/${pageId}?environmentId=${ENVIRONMENT_ID}&projectId=${PROJECT_ID}`,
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
  const scene = (projectId: string) =>
    screen.getByRole("button", { name: `World of ${projectId}` });
  const read = (client: FeatureClient, projectId: string) =>
    client.invoke(plugin, survey, "survey", { scope: projectScope(projectId) });
  const last = () => renders.at(-1)!;
  const ready = (projectId: string) =>
    rs.waitFor(() =>
      expect(last().client.availability(plugin, survey, projectScope(projectId)).available).toBe(
        true,
      ),
    );
  if (!options.thread) {
    await expect.element(scene(PROJECT_ID)).toBeVisible();
    await ready(PROJECT_ID);
    await rs.waitFor(() => expect(last().props.presentation).toBeDefined());
  }
  return {
    app: stack.move(),
    screen,
    router,
    thread,
    threadPath,
    renders,
    panels,
    mounts,
    reads,
    scene,
    read,
    last,
    ready,
    /** Watches the current client from inside every later render. */
    hold: () => {
      held.client = last().client;
      held.projectId = last().props.scope.projectId!;
      return held.client;
    },
    heldAvailable,
    disable: () => uninstall(),
    reload: () => {
      uninstall = install();
    },
  };
}

const grant = (scopes: ReadonlyArray<AuthEnvironmentScope>) => {
  const atom = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const current = AsyncResult.getOrThrow(appAtomRegistry.get(atom));
  appAtomRegistry
    .ensureNode(atom)
    .setInitialValue(AsyncResult.success({ ...current, scopes: [...scopes] }));
};
const without = (scope: AuthEnvironmentScope) =>
  AuthStandardClientScopes.filter((entry) => entry !== scope);

it("keeps an opted-in page across projects and revokes the old project before showing the new one", async () => {
  const world = await openWorld({ retain: true });
  await using _app = world.app;
  const { scene, read, last, reads, renders, mounts } = world;
  await scene(PROJECT_ID).click();
  const origin = last();
  const oldClient = world.hold();
  const pending = read(oldClient, PROJECT_ID);
  await rs.waitFor(() => expect(reads).toHaveLength(1));
  const before = renders.length;

  await expect(
    act(() => origin.props.projectNavigation!.openProject(other.id, pageId)),
  ).resolves.toEqual({ status: "completed" });
  await expect.element(scene(other.id)).toHaveAttribute("aria-pressed", "true");
  await world.ready(other.id);
  expect(mounts).toEqual({ opened: 1, closed: 0 });

  const arrived = renders.slice(before).filter(({ props }) => props.scope.projectId === other.id);
  expect(arrived.length).toBeGreaterThan(0);
  for (const { client, props, heldAvailable } of arrived) {
    expect(heldAvailable).toBe(false);
    expect(client).not.toBe(oldClient);
    expect(client.availability(plugin, survey, projectScope(other.id)).available).toBe(true);
    expect(client.availability(plugin, survey, projectScope(PROJECT_ID))).toEqual({
      available: false,
      code: "invalid-scope",
    });
    expect(props.projectNavigation).not.toBe(origin.props.projectNavigation);
    expect(props.pageInstance).toBe(origin.props.pageInstance);
    expect(props.presentation).toBe(origin.props.presentation);
  }

  // The server answers the old project's read after the page has moved on.
  reads[0]!.answer("old project data");
  await expect(pending).resolves.toEqual({ ok: false, code: "cancelled", retryable: false });
  const resource = {
    kind: "runtime-request",
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    threadId: world.thread.id,
    requestId: "request",
  } as const;
  const expectOriginRevoked = async () => {
    expect(world.heldAvailable()).toBe(false);
    await expect(read(oldClient, PROJECT_ID)).resolves.toMatchObject({ code: "cancelled" });
    expect(origin.props.projectNavigation!.getSnapshot()).toEqual([]);
    await expect(origin.props.openPluginView(pageId)).resolves.toBe(false);
    await expect(origin.props.actions!.openRuntimeRequest(resource)).resolves.toEqual({
      status: "refused",
      reason: "inactive",
    });
  };
  await expectOriginRevoked();
  expect(reads).toHaveLength(1);

  // The same URL is a new visit: the first visit's capabilities stay revoked.
  await act(() => world.router.history.back());
  await expect.element(scene(PROJECT_ID)).toHaveAttribute("aria-pressed", "true");
  await world.ready(PROJECT_ID);
  expect(mounts).toEqual({ opened: 1, closed: 0 });
  await expectOriginRevoked();
  const returned = read(last().client, PROJECT_ID);
  await rs.waitFor(() => expect(reads).toHaveLength(2));
  reads[1]!.answer("fresh");
  await expect(returned).resolves.toEqual({ ok: true, value: "fresh" });
});

it("refuses the old client as soon as the route moves, before React renders", async () => {
  const world = await openWorld({ retain: true });
  await using _app = world.app;
  world.hold();
  const rendered = world.renders.length;
  await act(async () => {
    const travel = world.router.navigate(link(other.id));
    expect(world.renders).toHaveLength(rendered);
    expect(world.heldAvailable()).toBe(false);
    await travel;
  });
  await expect.element(world.scene(other.id)).toBeVisible();
});

it("gives a retained page a working client after an abandoned navigation", async () => {
  const world = await openWorld({ retain: true });
  await using _app = world.app;
  const oldClient = world.hold();
  const { actions, navigation } = world.last();
  const settings = world.router.routesById["/_chat/settings"];
  const { beforeLoad } = settings.options;
  const chunk = Promise.withResolvers<void>();
  settings.options.beforeLoad = () => chunk.promise;
  world.app.defer(() => {
    settings.options.beforeLoad = beforeLoad!;
    chunk.resolve();
  });
  await act(() => void world.router.navigate({ to: "/settings" }));
  await rs.waitFor(() => expect(world.router.state.location.pathname).toBe("/settings"));
  await act(() => grant(AuthStandardClientScopes));
  await act(() => world.router.history.back());
  await world.ready(PROJECT_ID);
  expect(world.mounts).toEqual({ opened: 1, closed: 0 });
  expect(world.last().client).not.toBe(oldClient);
  expect(world.heldAvailable()).toBe(false);
  // The hooks recover with the client, and what they returned before the navigation does not.
  expect(world.last().navigation!.getSnapshot()).toHaveLength(2);
  expect(navigation!.getSnapshot()).toEqual([]);
  const missing = {
    kind: "runtime-request",
    environmentId: ENVIRONMENT_ID,
    threadId: world.thread.id,
    requestId: "missing",
  } as const;
  using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () =>
    Effect.succeed({}),
  );
  await expect(world.last().actions!.openRuntimeRequest(missing)).resolves.toEqual({
    status: "refused",
    reason: "unavailable",
  });
  await expect(actions!.openRuntimeRequest(missing)).resolves.toEqual({
    status: "refused",
    reason: "inactive",
  });
});

it("ends a client from a render that suspended once another visit mounts", async () => {
  const ready = Promise.withResolvers<void>();
  const world = await openWorld({
    retain: true,
    suspendIn: { projectId: other.id, until: ready.promise },
  });
  await using _app = world.app;
  await act(() => world.router.navigate(link(other.id)));
  await rs.waitFor(() => expect(world.last().props.scope.projectId).toBe(other.id));
  const abandoned = world.last().client;
  await act(() => world.router.navigate(link(PROJECT_ID)));
  await world.ready(PROJECT_ID);
  await act(async () => {
    await world.router.navigate(link(other.id));
    ready.resolve();
  });
  await world.ready(other.id);
  expect(world.last().client).not.toBe(abandoned);
  expect(abandoned.availability(plugin, survey, projectScope(other.id)).available).toBe(false);
});

it("closes an open source when the page moves to another project", async () => {
  const world = await openWorld({ retain: true });
  await using _app = world.app;
  const checkoutDigest = "a".repeat(64);
  using _owner = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({
      thread: { id: world.thread.id, projectId: PROJECT_ID, worktreePath: null, deletedAt: null },
    }),
  );
  using _file = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "src/a.ts",
      contents: "first project",
      byteLength: 13,
      truncated: false,
      sourceIdentity: { checkoutDigest, sha256: "b".repeat(64) },
    }),
  );
  await expect(
    world.last().actions!.openSource!({
      kind: "workspace",
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      threadId: world.thread.id,
      path: "src/a.ts",
      checkoutDigest,
      line: 1,
      sha256: "b".repeat(64),
    }),
  ).resolves.toEqual({ status: "completed" });
  await expect.element(page.getByRole("dialog", { name: /src\/a\.ts/ })).toBeVisible();
  await act(() => world.router.navigate(link(other.id)));
  await expect.element(world.scene(other.id)).toBeVisible();
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
});

it("remounts a page that did not opt in, and a retained page whose own project is replaced", async () => {
  {
    const world = await openWorld();
    await using _app = world.app;
    await world.scene(PROJECT_ID).click();
    const { props } = world.last();
    world.hold();
    await act(() => world.router.navigate(link(other.id)));
    await expect.element(world.scene(other.id)).toHaveAttribute("aria-pressed", "false");
    expect(world.mounts).toEqual({ opened: 2, closed: 1 });
    expect(world.heldAvailable()).toBe(false);
    expect(world.last().props.pageInstance).toBe(props.pageInstance);
  }
  const world = await openWorld({ retain: true });
  await using _app = world.app;
  await world.scene(PROJECT_ID).click();
  world.hold();
  const project = environmentProjects.projectAtom({
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
  });
  const current = appAtomRegistry.get(project)!;
  await act(() =>
    appAtomRegistry
      .ensureNode(project)
      .setInitialValue({ ...current, workspaceRoot: "/workspace/replaced" }),
  );
  await expect.element(world.scene(PROJECT_ID)).toHaveAttribute("aria-pressed", "false");
  expect(world.mounts).toEqual({ opened: 2, closed: 1 });
  expect(world.heldAvailable()).toBe(false);
});

it.for(["access", "disable", "reload", "error"] as const)(
  "drops a retained page when %s interrupts a project change",
  async (interruption) => {
    const world = await openWorld({
      retain: true,
      ...(interruption === "error" && { failIn: other.id }),
    });
    await using _app = world.app;
    await world.scene(PROJECT_ID).click();
    const origin = world.last();
    const oldClient = world.hold();
    const pending = world.read(oldClient, PROJECT_ID);
    await rs.waitFor(() => expect(world.reads).toHaveLength(1));
    using _silenced = rs.spyOn(console, "error").mockImplementation(() => {});

    await act(async () => {
      const travel = world.router.navigate(link(other.id));
      if (interruption === "access") grant(without(AuthOrchestrationReadScope));
      if (interruption === "disable") world.disable();
      if (interruption === "reload") world.reload();
      await travel;
    });
    if (interruption === "reload") {
      await expect.element(world.scene(other.id)).toHaveAttribute("aria-pressed", "false");
      expect(world.mounts).toEqual({ opened: 2, closed: 1 });
      await rs.waitFor(() => expect(world.last().props.presentation).toBeDefined());
      expect(world.last().props.presentation).not.toBe(origin.props.presentation);
      expect(world.last().props.pageInstance).not.toBe(origin.props.pageInstance);
    } else {
      await expect
        .element(
          world.screen.getByText(
            interruption === "error"
              ? /stopped unexpectedly\.$/
              : "This extension page is unavailable.",
          ),
        )
        .toBeVisible();
      expect(world.mounts).toEqual({ opened: 1, closed: 1 });
    }
    expect(world.heldAvailable()).toBe(false);
    world.reads[0]!.answer("old project data");
    await expect(pending).resolves.toMatchObject({ ok: false, code: "cancelled" });
    await expect(origin.props.openPluginView(pageId)).resolves.toBe(false);
    expect(origin.props.projectNavigation!.getSnapshot()).toEqual([]);
  },
);

it("shares one presentation identity between the thread panel and the project page", async () => {
  const world = await openWorld({ thread: true });
  await using _app = world.app;
  const ref = { environmentId: ENVIRONMENT_ID, threadId: world.thread.id };
  const paneText = world.screen.getByText("World pane", { exact: true }).last();
  await act(() => useRightPanelStore.getState().openPluginPanel(ref, paneId, pane.title));
  await expect.element(paneText).toBeVisible();
  await rs.waitFor(() => expect(world.panels.at(-1)?.presentation).toBeDefined(), 10_000);
  const shared = world.panels.at(-1)!.presentation!;
  expect(Object.isFrozen(shared)).toBe(true);
  expect(Reflect.ownKeys(shared)).toEqual([]);

  const openPage = async () => {
    await act(() => world.router.navigate(link(PROJECT_ID)));
    await expect.element(world.scene(PROJECT_ID)).toBeVisible();
    return world.last().props.presentation;
  };
  const openThread = async () => {
    const seen = world.panels.length;
    await act(() => world.router.navigate({ href: world.threadPath }));
    await rs.waitFor(() => expect(world.panels.length).toBeGreaterThan(seen));
    return world.panels.at(-1)!.presentation;
  };
  const leave = () => act(() => world.router.navigate({ to: "/settings" }));
  expect(await openPage()).toBe(shared);
  expect(await openThread()).toBe(shared);

  // Nothing is mounted here. A plain revalidation keeps the identity.
  await leave();
  await act(() => grant(AuthStandardClientScopes));
  expect(await openPage()).toBe(shared);

  // A grant that was lost and restored between two mounts does not.
  await leave();
  await act(() => grant(without(AuthFilesystemReadScope)));
  await act(() => grant(AuthStandardClientScopes));
  const restored = await openPage();
  expect(restored).toBeDefined();
  expect(restored).not.toBe(shared);

  await act(() => publishFeaturePlugins([{ ...plugin, generation: "next" }]));
  await rs.waitFor(() => expect(world.last().props.presentation).not.toBe(restored));
  const republished = world.last().props.presentation;
  expect(republished).toBeDefined();
  expect(await openThread()).toBe(republished);

  // The retained panel props stop naming the identity once the plugin is gone.
  const props = world.panels.at(-1)!;
  await act(() => world.disable());
  expect(props.presentation).toBeUndefined();
});

it("withholds the identity from a panel drawn in another window", async () => {
  const world = await openWorld({ thread: true });
  await using _app = world.app;
  const ref = { environmentId: ENVIRONMENT_ID, threadId: world.thread.id };
  const frame = document.createElement("iframe");
  document.body.appendChild(frame);
  using _frame = {
    [Symbol.dispose]: () => {
      closeThreadPopout(ref);
      frame.remove();
    },
  };
  using _window = rs.spyOn(window, "open").mockReturnValue(frame.contentWindow);
  await act(() => useRightPanelStore.getState().openPluginPanel(ref, paneId, pane.title));
  await rs.waitFor(() => expect(world.panels.at(-1)?.presentation).toBeDefined());
  const seen = world.panels.length;
  await act(() => world.router.navigate({ to: "/settings" }));
  await act(() => openThreadPopout(ref, () => import("~/components/threadPopoutChat")));
  await act(() => useRightPanelStore.getState().openPluginPanel(ref, paneId, pane.title));
  await rs.waitFor(() => expect(world.panels.length).toBeGreaterThan(seen));
  expect(world.panels.at(-1)!.presentation).toBeUndefined();
});
