import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { SCREEN_VIEW_HOLD_MS } from "@t3tools/client-runtime/pluginRuntime/screenView";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { PluginCatalog } from "@t3tools/contracts/pluginCatalog";
import type { PluginOperationInput } from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { PluginSearchRequest, ScreenViewProps } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import { within } from "@testing-library/dom";

import "~/index.css";
import "~/components/ChatView";
import { openCommandPalette } from "~/commandPaletteBus";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { getUiComposition, installUiComposition } from "~/federation/uiComposition";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { closeThreadPopout, openThreadPopout } from "~/threadPopoutStore";
import { useUiStateStore } from "~/uiStateStore";
import { asLocator, pressKeys, typeKeys } from "./browserActions";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dropConnection,
  installFakeEnvironment,
  makeServerConfig,
  type OpenSession,
  publishFakeThreads,
  publishFeaturePlugins,
  publishServerConfig,
  removeFakeProject,
  threadWithHistory,
  withRequest,
  type FakeThread,
} from "./fakeEnvironment";
import { openApp } from "./openApp";
import { act } from "./render";

const source = { kind: "search.source", localId: "decisions", order: 1 } as const;
const overview = {
  kind: "navigation.page",
  localId: "overview",
  title: "Overview",
  order: 0,
} as const;
const release = {
  format: 1,
  pluginId: "example/world",
  releaseId: "v1",
  ...uiHostCompatibility,
  contributions: [overview, source],
  views: ["village"],
  artifacts: { web: { entry: "/plugin/mf-manifest.json", expose: "./ui" } },
} as const;
const viewId = `${release.pluginId}/village`;
const survey = { localId: "survey", scope: "project", access: "read", version: "1" } as const;
const notes = { localId: "notes", scope: "thread", access: "read", version: "1" } as const;
const schemas = { input: Schema.String, output: Schema.String, error: Schema.String };
const readSurvey = defineFeatureOperation({ ...survey, ...schemas });
const readNotes = defineFeatureOperation({ ...notes, ...schemas });
const TITLE = "Village";
const plugin = {
  pluginId: release.pluginId,
  releaseId: release.releaseId,
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  generation: "active",
  available: true,
  operations: [survey, notes],
  screens: [
    {
      localId: "village",
      title: TITLE,
      description: "Walk your folders and watch agents at work in one world.",
      operationId: "survey",
      placements: ["sidebar"],
      view: true,
    },
  ],
} as const;
const PROJECT_KEY = `${ENVIRONMENT_ID}:/workspace/render`;
const other = { id: ProjectId.make("project-other"), title: "Other project" };

/** The entry in the right panel's menus, which also names the key that opens it. */
const WITH_KEY = new RegExp(`^${TITLE}( [A-Z])?$`);
const readAs = (element: HTMLElement) => {
  const copy = element.cloneNode(true) as HTMLElement;
  for (const key of copy.querySelectorAll("kbd, [data-slot=menu-shortcut]")) key.remove();
  return copy.textContent?.trim();
};
/** Every control under `root` a user would read as a way into the view. */
const named = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>("button, a, [role=menuitem], [role=option]")].filter(
    (element) => element.checkVisibility() && readAs(element) === TITLE,
  );
const sidebar = () => document.querySelector('[data-sidebar="sidebar"]')!;
const details = () => named(document).filter((element) => !sidebar().contains(element));

const catalog: PluginCatalog = {
  registries: [],
  plugins: [
    {
      pluginId: release.pluginId,
      kind: "feature",
      title: "World",
      description: "A fixture",
      installed: { releaseId: release.releaseId, enabled: true },
      update: "none",
      usedBy: [],
      hasSettings: false,
    },
  ],
  restartRequired: false,
  canRollback: { provider: false, feature: false },
  overridden: { provider: false, feature: false },
};

/** How plugin code goes wrong while it draws. */
type Breakage = "render" | "effect loop" | "snapshot loop";

function EffectLoop() {
  const [count, setCount] = useState(0);
  // oxlint-disable-next-line react/set-state-in-effect -- the fault this fixture stands for
  useLayoutEffect(() => setCount(count + 1));
  return <p>{count}</p>;
}

/** A list that is another one on every read, held in state as a plugin does to compare two. */
function SnapshotLoop() {
  const listed = useSyncExternalStore(
    () => () => undefined,
    () => [],
  );
  const [held, hold] = useState({ listed });
  // oxlint-disable-next-line react/set-state-in-effect -- the fault this fixture stands for
  useLayoutEffect(() => hold({ listed }), [listed]);
  return <p>{held.listed.length}</p>;
}

/** What the fixture view saw of its own life, over every scene of one test. */
function createProbe() {
  const canvases = new Set<HTMLCanvasElement>();
  return {
    mounts: 0,
    unmounts: 0,
    canvases,
    frames: 0,
    held: new Set<string>(),
    blurs: 0,
    breakWith: (_how: Breakage): void => undefined,
    pageBreaks: false,
    props: undefined as unknown as ScreenViewProps,
    client: undefined as unknown as FeatureClient,
  };
}
type Probe = ReturnType<typeof createProbe>;

/** A canvas that draws while it has a size, a field, and the keys the user holds down. */
function createWorld(probe: Probe) {
  return function World(props: ScreenViewProps) {
    probe.props = props;
    probe.client = useFeatureClient();
    const [broken, setBroken] = useState<Breakage | null>(null);
    probe.breakWith = setBroken;
    const canvas = useRef<HTMLCanvasElement>(null);
    useEffect(() => {
      const element = canvas.current!;
      const view = element.ownerDocument.defaultView!;
      probe.mounts += 1;
      probe.canvases.add(element);
      let frame = 0;
      const draw = () => {
        probe.frames += 1;
        frame = view.requestAnimationFrame(draw);
      };
      const size = new ResizeObserver(([entry]) => {
        view.cancelAnimationFrame(frame);
        if (entry!.contentRect.width > 0) draw();
      });
      size.observe(element);
      const down = (event: KeyboardEvent) => void probe.held.add(event.key);
      const up = (event: KeyboardEvent) => void probe.held.delete(event.key);
      view.addEventListener("keydown", down);
      view.addEventListener("keyup", up);
      return () => {
        probe.unmounts += 1;
        view.cancelAnimationFrame(frame);
        size.disconnect();
        view.removeEventListener("keydown", down);
        view.removeEventListener("keyup", up);
      };
    }, []);
    const { hand, place, travel } = props;
    const projects = useSyncExternalStore(travel.projects.subscribe, travel.projects.getSnapshot);
    if (broken === "render") throw new Error("The harbor is gone");
    return (
      <section
        aria-label="World"
        className="flex flex-1 flex-col"
        onBlur={() => {
          probe.blurs += 1;
          probe.held.clear();
        }}
      >
        <canvas ref={canvas} className="h-40 w-full" />
        <input aria-label="Name" />
        <output data-testid="stand">
          {[place.projectId, hand.at, hand.at === "none" ? "" : hand.thread.threadId].join(" ")}
        </output>
        <output data-testid="projects">
          {projects.map((project) => project.label).join(", ")}
        </output>
        {broken === "effect loop" ? <EffectLoop /> : null}
        {broken === "snapshot loop" ? <SnapshotLoop /> : null}
        {hand.at === "here" && hand.result ? <h2>{hand.result.key}</h2> : null}
      </section>
    );
  };
}

function installWorld(probe: Probe, release_: typeof release | Omit<typeof release, "views">) {
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release: release_ }],
  });
  const search = async ({ query }: PluginSearchRequest) => ({
    results: query.startsWith("quay")
      ? [
          {
            id: "hit",
            title: "Build the quay",
            destination: { pageId: viewId, resultKey: "decision:7" },
          },
        ]
      : [],
  });
  registry.register(release_, {
    uiPlugin: {
      ...release_,
      target: "web",
      contributions: [
        {
          ...overview,
          Component: () => {
            if (probe.pageBreaks) throw new Error("The overview is gone");
            return <p>Overview page</p>;
          },
        },
        { ...source, search },
      ],
      ...("views" in release_ && { views: { village: { Component: createWorld(probe) } } }),
    },
  });
  return installUiComposition(registry);
}

const first = threadWithHistory("first", 1);
const second = threadWithHistory("second", 1);
const routeOf = (thread: Pick<FakeThread, "id">) => `/${ENVIRONMENT_ID}/${thread.id}`;
const pagePath = `/extensions/${viewId}?environmentId=${ENVIRONMENT_ID}&projectId=${PROJECT_ID}`;

async function openWorld(
  path: string,
  options: {
    threads?: ReadonlyArray<FakeThread>;
    withoutView?: true;
    openSession?: OpenSession;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  await page.viewport(1440, 900);
  const { view: _view, ...screen } = plugin.screens[0];
  stack.use(
    installFakeEnvironment(options.threads ?? [first, second], {
      extraProjects: [other],
      ...(options.openSession && { openSession: options.openSession }),
      featurePlugins: [{ ...plugin, screens: options.withoutView ? [screen] : plugin.screens }],
    }),
  );
  stack.use(answerRpc(WS_METHODS.serverListPlugins, () => Effect.succeed(catalog)));
  const { environment } = makeServerConfig([CODEX_PROVIDER]);
  publishServerConfig({
    environment: {
      ...environment,
      capabilities: { ...environment.capabilities, pluginCatalog: true },
    },
  });
  // The panel remembers each thread's tabs across tests.
  const panels = useRightPanelStore.getState();
  stack.defer(() => void useRightPanelStore.setState(panels));
  // The sidebar offers a screen for the one project it is filtered to.
  useUiStateStore.getState().setSidebarProjectScopeKeys([PROJECT_KEY]);
  stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys([]));
  const probe = createProbe();
  const { views: _views, ...plain } = release;
  const install = () => installWorld(probe, options.withoutView ? plain : release);
  let uninstall = install();
  stack.defer(() => uninstall());
  const app = stack.use(await openApp(path, (router) => stack.defer(startWorkspaceFocus(router))));
  const stand = app.getByTestId("stand");
  const standsAt = (text: string) => expect.element(stand).toHaveText(text);
  return {
    app: stack.move(),
    screen: app,
    router: app.router,
    probe,
    standsAt,
    open: (thread: Pick<FakeThread, "id">) =>
      act(() => app.router.navigate({ href: routeOf(thread) })),
    openFromSidebar: async () => {
      await rs.waitFor(() => expect(named(sidebar())).toHaveLength(1));
      await asLocator(named(sidebar())[0]!).click();
    },
    reload: () => {
      uninstall();
      uninstall = install();
    },
    oneScene: () => {
      expect({ mounts: probe.mounts, unmounts: probe.unmounts }).toEqual({
        mounts: 1,
        unmounts: 0,
      });
      expect(probe.canvases.size).toBe(1);
      expect(document.querySelectorAll('section[aria-label="World"]')).toHaveLength(1);
    },
  };
}

/** Replaces what the app's session may do. */
const grant = (scopes: ReadonlyArray<AuthEnvironmentScope>) => {
  const access = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const session = AsyncResult.getOrThrow(appAtomRegistry.get(access));
  appAtomRegistry
    .ensureNode(access)
    .setInitialValue(AsyncResult.success({ ...session, scopes: [...scopes] }));
};

/** Whether the user can write to the thread while the view is on screen. */
const chatIs = (state: "beside" | "covered") =>
  rs.waitFor(() =>
    expect(document.querySelector<HTMLElement>("[data-chat-column]")?.inert).toBe(
      state === "covered",
    ),
  );

/** Runs the hold's timer on demand, and leaves every other timer real. */
function holdTimer() {
  const real = window.setTimeout.bind(window);
  const waiting = new Map<number, () => void>();
  const set = rs.spyOn(window, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay !== SCREEN_VIEW_HOLD_MS) return real(callback, delay, ...args);
    const id = real(() => undefined, 0);
    waiting.set(id, () => callback(...args));
    return id;
  }) as typeof window.setTimeout);
  const clear = rs.spyOn(window, "clearTimeout").mockImplementation(((id?: number) => {
    if (id !== undefined) waiting.delete(id);
  }) as typeof window.clearTimeout);
  return {
    isWaiting: () => waiting.size > 0,
    runOut: () =>
      act(() => {
        for (const [id, run] of waiting) {
          waiting.delete(id);
          run();
        }
      }),
    [Symbol.dispose]: () => {
      set.mockRestore();
      clear.mockRestore();
    },
  };
}

it("keeps one mount and one canvas wherever the view is shown", async () => {
  const world = await openWorld(routeOf(first));
  await using _app = world.app;
  const { screen, probe, standsAt, oneScene } = world;

  await world.openFromSidebar();
  await standsAt(`${PROJECT_ID} here first`);
  await chatIs("beside");
  oneScene();
  const docked = probe.canvases.values().next().value!.getBoundingClientRect().width;

  await screen.getByRole("button", { name: "Full view" }).first().click();
  await chatIs("covered");
  await rs.waitFor(() =>
    expect([...probe.canvases][0]!.getBoundingClientRect().width).toBeGreaterThan(docked),
  );
  oneScene();

  // The next conversation takes the view at the size the user gave it.
  await world.open(second);
  await standsAt(`${PROJECT_ID} here second`);
  await chatIs("covered");
  await screen.getByRole("button", { name: "Dock" }).first().click();
  await chatIs("beside");
  oneScene();

  // A visit keeps the chat and its size, and only the way back leads home.
  const atHome = probe.props.travel;
  await expect(act(() => atHome.go(other.id))).resolves.toEqual({ status: "completed" });
  await standsAt(`${other.id} elsewhere second`);
  await chatIs("beside");
  const away = probe.props.hand;
  if (away.at !== "elsewhere") throw new Error("The view did not leave its thread's project");
  await expect(act(() => away.back())).resolves.toEqual({ status: "completed" });
  await standsAt(`${PROJECT_ID} here second`);
  oneScene();

  openCommandPalette({ query: "quay" });
  await page.getByRole("option", { name: /Build the quay/ }).click();
  await expect.element(screen.getByRole("heading", { name: "decision:7" })).toBeVisible();
  await standsAt(`${PROJECT_ID} here second`);
  const found = probe.props.hand;
  if (found.at !== "here") throw new Error("The result lost its thread");
  await act(() => found.result!.close());
  await expect.element(screen.getByRole("heading", { name: "decision:7" })).not.toBeAttached();
  oneScene();

  // Another tab hides it, and its own tab brings the same scene back.
  const ref = scopeThreadRef(ENVIRONMENT_ID, second.id);
  await act(() => useRightPanelStore.getState().open(ref, "files"));
  await expect.element(screen.getByTestId("stand")).not.toBeVisible();
  await act(() => Promise.resolve());
  const still = probe.frames;
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(probe.frames - still).toBeLessThanOrEqual(1);
  await act(() => useRightPanelStore.getState().openPluginPanel(ref, viewId, TITLE));
  await standsAt(`${PROJECT_ID} here second`);
  await rs.waitFor(() => expect(probe.frames).toBeGreaterThan(still + 1));
  oneScene();

  // Its own page has no thread, and picking one docks it beside that thread.
  await act(() => world.router.navigate({ href: pagePath }));
  await standsAt(`${PROJECT_ID} none`);
  oneScene();
  await expect(act(() => probe.props.travel.go(other.id))).resolves.toEqual({
    status: "completed",
  });
  await standsAt(`${other.id} none`);
  expect(world.router.state.location.search).toEqual({
    environmentId: ENVIRONMENT_ID,
    projectId: other.id,
  });
  await act(() => world.router.history.back());
  await standsAt(`${PROJECT_ID} none`);
  oneScene();
  await world.open(first);
  await standsAt(`${PROJECT_ID} here first`);
  await chatIs("beside");
  oneScene();
});

it("ends a hidden scene when its hold runs out, and starts a new one when shown again", async () => {
  const world = await openWorld(routeOf(first));
  await using _app = world.app;
  using hold = holdTimer();
  await world.openFromSidebar();
  await world.standsAt(`${PROJECT_ID} here first`);
  expect(hold.isWaiting()).toBe(false);
  const ref = scopeThreadRef(ENVIRONMENT_ID, first.id);
  await act(() => useRightPanelStore.getState().open(ref, "files"));
  await rs.waitFor(() => expect(hold.isWaiting()).toBe(true));
  world.oneScene();
  await hold.runOut();
  expect(world.probe).toMatchObject({ mounts: 1, unmounts: 1 });

  await act(() => useRightPanelStore.getState().openPluginPanel(ref, viewId, TITLE));
  await world.standsAt(`${PROJECT_ID} here first`);
  expect(world.probe).toMatchObject({ mounts: 2, unmounts: 1 });
  expect(world.probe.canvases.size).toBe(2);
});

it.each(["moveBefore", "appendChild"] as const)(
  "keeps focus and held keys between the page and the panel with %s",
  async (method) => {
    const native = Object.getOwnPropertyDescriptor(Element.prototype, "moveBefore");
    if (method === "moveBefore") expect(native).toBeDefined();
    else Reflect.deleteProperty(Element.prototype, "moveBefore");
    using _method = {
      [Symbol.dispose]: () => {
        if (native) Object.defineProperty(Element.prototype, "moveBefore", native);
      },
    };
    const world = await openWorld(routeOf(first));
    await using _app = world.app;
    await world.openFromSidebar();
    await world.standsAt(`${PROJECT_ID} here first`);
    const field = within(document.body).getByRole("textbox", { name: "Name" });
    await typeKeys(field, "harbor");
    await pressKeys("{w>}");
    expect([...world.probe.held]).toContain("w");
    world.probe.blurs = 0;
    await act(() => world.router.navigate({ href: pagePath }));
    await world.standsAt(`${PROJECT_ID} none`);
    expect(document.activeElement).toBe(field);
    expect(world.probe.blurs).toBe(0);
    expect([...world.probe.held]).toContain("w");
    await pressKeys("{/w}");
    expect([...world.probe.held]).not.toContain("w");
    world.oneScene();
  },
);

it("drops an answer asked for with another thread in hand, or in another stay", async () => {
  const world = await openWorld(routeOf(first));
  await using _app = world.app;
  const answers: Array<() => void> = [];
  using _reads = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
    const reply = Promise.withResolvers<string>();
    answers.push(() => reply.resolve("late"));
    // Uninterruptible, so an answer can still arrive after its reader was revoked.
    return Effect.promise(() => reply.promise).pipe(
      Effect.map((value) => ({ requestId: input.requestId, value })),
      Effect.uninterruptible,
    );
  });
  await world.openFromSidebar();
  await world.standsAt(`${PROJECT_ID} here first`);
  const threadScope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: first.id };
  const projectScope = {
    type: "project",
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
  } as const;
  await rs.waitFor(() =>
    expect(world.probe.client.availability(plugin, readNotes, threadScope).available).toBe(true),
  );
  const client = world.probe.client;
  const withFirst = world.probe.props.travel;
  const pending = client.invoke(plugin, readNotes, "notes", { scope: threadScope });
  await rs.waitFor(() => expect(answers).toHaveLength(1));
  await world.open(second);
  await world.standsAt(`${PROJECT_ID} here second`);
  answers[0]!();
  await expect(pending).resolves.toMatchObject({ ok: false, code: "cancelled" });

  // The same thread again, but after a visit: the project read belongs to the stay before it.
  const before = world.probe.client;
  const stay = world.probe.props.place.stay;
  await expect(act(() => withFirst.go(other.id))).resolves.toMatchObject({ status: "refused" });
  await world.standsAt(`${PROJECT_ID} here second`);
  const outdated = before.invoke(plugin, readSurvey, "survey", { scope: projectScope });
  await rs.waitFor(() => expect(answers).toHaveLength(2));
  await act(() => world.probe.props.travel.go(other.id));
  // No tool of the thread works while the view is away from its project.
  expect(
    world.probe.client.availability(plugin, readNotes, { ...threadScope, threadId: second.id }),
  ).toMatchObject({ available: false });
  await act(() => world.probe.props.travel.go(PROJECT_ID));
  await world.standsAt(`${PROJECT_ID} here second`);
  expect(world.probe.props.place.stay).not.toBe(stay);
  answers[1]!();
  await expect(outdated).resolves.toMatchObject({ ok: false, code: "cancelled" });
  const current = world.probe.client.invoke(plugin, readSurvey, "survey", { scope: projectScope });
  await rs.waitFor(() => expect(answers).toHaveLength(3));
  answers[2]!();
  await expect(current).resolves.toEqual({ ok: true, value: "late" });
  world.oneScene();
});

it("starts a new scene when a grant is withdrawn or the plugin reloads", async () => {
  const world = await openWorld(routeOf(first));
  await using app = world.app;
  await world.openFromSidebar();
  await world.standsAt(`${PROJECT_ID} here first`);
  // The session outlives this test's environment.
  app.defer(() => grant(AuthStandardClientScopes));
  const { client } = world.probe;
  const reply = Promise.withResolvers<string>();
  using _reads = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) =>
    Effect.promise(() => reply.promise).pipe(
      Effect.map((value) => ({ requestId: input.requestId, value })),
      Effect.uninterruptible,
    ),
  );
  const projectScope = {
    type: "project",
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
  } as const;
  await rs.waitFor(() =>
    expect(client.availability(plugin, readSurvey, projectScope).available).toBe(true),
  );
  const { stay } = world.probe.props.place;
  const pending = client.invoke(plugin, readSurvey, "survey", { scope: projectScope });
  await act(() =>
    grant(AuthStandardClientScopes.filter((scope) => scope !== AuthFilesystemReadScope)),
  );
  await world.standsAt(`${PROJECT_ID} here first`);
  expect(world.probe).toMatchObject({ mounts: 2, unmounts: 1 });
  reply.resolve("late");
  await expect(pending).resolves.toMatchObject({ ok: false, code: "cancelled" });
  expect(world.probe.props.place.stay).not.toBe(stay);
  expect(client.availability(plugin, readSurvey, projectScope).available).toBe(false);
  await act(world.reload);
  await world.standsAt(`${PROJECT_ID} here first`);
  expect(world.probe).toMatchObject({ mounts: 3, unmounts: 2 });
});

/** The server, as a user who stops and starts it sees it. */
function stoppableServer() {
  let down: Deferred.Deferred<void> | null = null;
  return {
    openSession: ((session) =>
      (down ? Deferred.await(down) : Effect.void).pipe(Effect.as(session))) satisfies OpenSession,
    stop: () => {
      down = Deferred.makeUnsafe<void>();
      dropConnection(new ConnectionTransientError({ reason: "network", detail: "Stopped" }));
    },
    start: () => {
      const opening = down!;
      down = null;
      Deferred.doneUnsafe(opening, Effect.void);
    },
  };
}

const says = (text: string) => page.getByRole("status").filter({ hasText: text });
/** Writes to the thread, which needs T3's shell, its chat and its composer. */
async function writeToTheThread(text: string) {
  const composer = document.querySelector<HTMLElement>(
    '[data-workspace-area="composer"] [contenteditable="true"]',
  )!;
  await typeKeys(composer, text);
  expect(composer.textContent).toContain(text);
}
/** Starting, as a server lists its plugins before it has activated them. */
const { generation: _generation, ...stopped } = plugin;
const starting = {
  ...stopped,
  available: false,
  startup: { status: "starting", phase: "activate", canRetry: false },
} as const;

it.each(["docked", "full"] as const)(
  "brings a %s view back in its place when its server restarts",
  async (size) => {
    const server = stoppableServer();
    const world = await openWorld(routeOf(first), { openSession: server.openSession });
    await using _app = world.app;
    await world.openFromSidebar();
    await act(() => world.probe.props.travel.go(other.id));
    await world.standsAt(`${other.id} elsewhere first`);
    if (size === "full") {
      await world.screen.getByRole("button", { name: "Full view" }).first().click();
      await chatIs("covered");
    }
    const { stay } = world.probe.props.place;

    await act(() => server.stop());
    await expect.element(says("Reconnecting…")).toBeVisible();
    await expect.element(world.screen.getByTestId("stand")).not.toBeVisible();
    expect(document.body.textContent).not.toMatch(/Enable its plugin/);
    if (size === "docked") await writeToTheThread("still here");

    publishFeaturePlugins([starting]);
    await act(() => server.start());
    await expect.element(says("Still starting.")).toBeVisible();
    // Each start of a server runs the release as another generation.
    await act(() => publishFeaturePlugins([{ ...plugin, generation: "restarted" }]));
    await expect.element(world.screen.getByTestId("stand")).toBeVisible();
    await world.standsAt(`${other.id} elsewhere first`);
    await chatIs(size === "full" ? "covered" : "beside");
    world.oneScene();
    expect(world.probe.props.place.stay).not.toBe(stay);
    await rs.waitFor(() => expect(named(sidebar())).toHaveLength(1));
    await page.getByRole("button", { name: "Add panel surface" }).click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    await rs.waitFor(() => expect(named(menu())).toHaveLength(1));
    await pressKeys("{Escape}");
  },
);

it.each(["render", "effect loop", "snapshot loop"] as const)(
  "keeps a %s failure inside the view, and runs the view again when asked",
  async (how) => {
    const world = await openWorld(routeOf(first));
    await using _app = world.app;
    await world.openFromSidebar();
    await world.standsAt(`${PROJECT_ID} here first`);
    await act(() => world.probe.breakWith(how));
    await expect.element(says(`${TITLE} stopped unexpectedly.`)).toBeVisible();
    await chatIs("beside");
    await writeToTheThread("still here");
    expect(getUiComposition().getSnapshot().diagnostics).toMatchObject([
      { contributionId: viewId, stage: "render" },
    ]);
    // Still a way in, and still what the other chat brings along.
    expect(named(sidebar())).toHaveLength(1);
    await world.open(second);
    await expect.element(says(`${TITLE} stopped unexpectedly.`)).toBeVisible();

    await page.getByRole("button", { name: "Try again" }).click();
    await world.standsAt(`${PROJECT_ID} here second`);
    expect(world.probe).toMatchObject({ mounts: 2, unmounts: 1 });
    expect(getUiComposition().getSnapshot().diagnostics).toEqual([]);
  },
);

it("runs a view that stopped again by itself once its server is back", async () => {
  const server = stoppableServer();
  const world = await openWorld(routeOf(first), { openSession: server.openSession });
  await using _app = world.app;
  await world.openFromSidebar();
  await world.standsAt(`${PROJECT_ID} here first`);
  await act(() => world.probe.breakWith("render"));
  await expect.element(says("stopped unexpectedly")).toBeVisible();
  await act(() => server.stop());
  await expect.element(says("Reconnecting…")).toBeVisible();
  await act(() => server.start());
  await world.standsAt(`${PROJECT_ID} here first`);
  expect(world.probe).toMatchObject({ mounts: 2, unmounts: 1 });
});

it("keeps a page's failure inside the page, and opens it again when asked", async () => {
  const world = await openWorld(pagePath.replace("village", "overview"));
  await using _app = world.app;
  await expect.element(page.getByText("Overview page")).toBeVisible();
  world.probe.pageBreaks = true;
  await world.open(first);
  await act(() => world.router.navigate({ href: pagePath.replace("village", "overview") }));
  await expect.element(says("Overview stopped unexpectedly.")).toBeVisible();
  expect(sidebar()).not.toBeNull();
  world.probe.pageBreaks = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.element(page.getByText("Overview page")).toBeVisible();
});

it("says that the plugin is off and where to turn it on, then shows it again", async () => {
  const world = await openWorld(routeOf(first));
  await using _app = world.app;
  await world.openFromSidebar();
  await world.standsAt(`${PROJECT_ID} here first`);
  await act(() => publishFeaturePlugins([{ ...stopped, available: false }]));
  await expect.element(says(`${TITLE} isn't running on this environment.`)).toBeVisible();
  expect(
    within(document.body).getByRole("link", { name: "Open Plugins" }).getAttribute("href"),
  ).toMatch(`/settings/plugins/${release.pluginId}`);
  await act(() => publishFeaturePlugins([plugin]));
  await world.standsAt(`${PROJECT_ID} here first`);
  expect(world.probe).toMatchObject({ mounts: 2, unmounts: 1 });
});

it("says that its access was withdrawn, and nothing that would not help", async () => {
  const world = await openWorld(routeOf(first));
  await using app = world.app;
  await world.openFromSidebar();
  await expect.element(world.screen.getByTestId("projects")).toContainText(other.title);
  app.defer(() => grant(AuthStandardClientScopes));
  await act(() =>
    grant(AuthStandardClientScopes.filter((scope) => scope !== AuthOrchestrationReadScope)),
  );
  await expect.element(says("This connection can't read from this plugin.")).toBeVisible();
  expect(document.querySelector("[data-screen-view-slot]")!.textContent).not.toMatch(
    /reconnect|enable/i,
  );
  await act(() => grant(AuthStandardClientScopes));
  await world.standsAt(`${PROJECT_ID} here first`);
  expect(world.probe).toMatchObject({ mounts: 2, unmounts: 1 });
});

it("names the thread a full view covers, and goes back beside it in one step", async () => {
  const world = await openWorld(routeOf(first));
  await using _app = world.app;
  await world.openFromSidebar();
  await world.standsAt(`${PROJECT_ID} here first`);
  const title = document.querySelector<HTMLElement>("[data-chat-header] h2")!;
  const { fontSize, fontWeight, fontFamily } = getComputedStyle(title);
  const back = page.getByRole("button", { name: `Back to ${first.title}` });
  await expect.element(back).not.toBeAttached();

  await world.screen.getByRole("button", { name: "Full view" }).first().click();
  await chatIs("covered");
  await expect.element(back).toBeVisible();
  const button = within(document.body).getByRole("button", { name: `Back to ${first.title}` });
  expect(button.textContent).toBe(first.title);
  // The chat header's own title, in a toolbar button's height.
  expect(getComputedStyle(button)).toMatchObject({ fontSize, fontWeight, fontFamily });
  expect(button.getBoundingClientRect().height).toBe(28);
  await world.open(second);
  await expect.element(page.getByRole("button", { name: `Back to ${second.title}` })).toBeVisible();
  await page.getByRole("button", { name: `Back to ${second.title}` }).click();
  await chatIs("beside");
  world.oneScene();
});

it("lists the view as its neighbours are listed, and opens it with its key", async () => {
  const world = await openWorld(routeOf(first));
  await using _app = world.app;
  await act(() => useRightPanelStore.getState().show(scopeThreadRef(ENVIRONMENT_ID, first.id)));
  await expect
    .element(
      page.getByRole("group", { name: "Open a surface" }).getByRole("button", { name: WITH_KEY }),
    )
    .toBeVisible();
  const launcher = within(document.body).getByRole("group", { name: "Open a surface" });
  const rowOf = (name: string) =>
    within(launcher).getByRole("button", { name: (label) => label.startsWith(name) });
  const look = (name: string) => {
    const row = rowOf(name);
    const { fontSize, fontWeight, color, borderRadius } = getComputedStyle(row);
    const leftOf = (selector: string) => row.querySelector(selector)!.getBoundingClientRect().left;
    const { left, width, height } = row.getBoundingClientRect();
    const icon = row.querySelector("svg")!.getBoundingClientRect().width;
    return {
      fontSize,
      fontWeight,
      color,
      borderRadius,
      left,
      width,
      height,
      icon,
      iconAt: leftOf("svg"),
      textAt: leftOf("span.truncate"),
      keyHeight: row.querySelector("kbd")!.getBoundingClientRect().height,
    };
  };
  expect(look(TITLE)).toEqual(look("Files"));
  expect(look(TITLE).height).toBe(32);
  // V and the letters after it belong to other surfaces.
  expect(rowOf(TITLE).querySelector("kbd")!.textContent).toBe("I");
  await act(() => launcher.focus());
  await pressKeys("i");
  await world.standsAt(`${PROJECT_ID} here first`);
});

it.each(["agents", "world"])(
  "is found in search by %s, a word of its description",
  async (query) => {
    const world = await openWorld(routeOf(first));
    await using _app = world.app;
    await rs.waitFor(() => expect(named(sidebar())).toHaveLength(1));
    openCommandPalette({ query });
    await expect.element(page.getByRole("option", { name: TITLE })).toBeVisible();
    await page.getByRole("option", { name: TITLE }).click();
    await world.standsAt(`${PROJECT_ID} here first`);
  },
);

it("docks beside an unsent thread, and its first send fills the hand in place", async () => {
  const draftId = DraftId.make("draft-village");
  const sent = { ...threadWithHistory("sent-village", 1) };
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make(sent.id),
    });
  const world = await openWorld(`/draft/${draftId}`, { threads: [first] });
  await using _app = world.app;
  await chatIs("beside");
  await act(() => useRightPanelStore.getState().show(scopeThreadRef(ENVIRONMENT_ID, sent.id)));
  await page
    .getByRole("group", { name: "Open a surface" })
    .getByRole("button", { name: WITH_KEY })
    .click();
  await world.standsAt(`${PROJECT_ID} none`);
  await chatIs("beside");
  await act(() => publishFakeThreads([first, sent]));
  await world.standsAt(`${PROJECT_ID} here sent-village`);
  world.oneScene();
});

it("answers the chat's own request in the chat, and another thread's over the view", async () => {
  const own = withRequest(first);
  const elsewhere = withRequest(second);
  const world = await openWorld(routeOf(own), { threads: [own, elsewhere] });
  await using _app = world.app;
  using _membership = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
    ({ threadIds }: { threadIds: ThreadId[] }) =>
      Effect.succeed(
        Object.fromEntries(threadIds.map((id) => [id, { title: id, projectId: PROJECT_ID }])),
      ),
  );
  const requestOf = (thread: FakeThread) =>
    ({
      kind: "runtime-request",
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      threadId: thread.id,
      requestId: thread.runtimeRequests!.at(-1)!.id,
    }) as const;
  await world.openFromSidebar();
  await world.standsAt(`${PROJECT_ID} here first`);
  await rs.waitFor(() => expect(world.probe.props.place.actions).toBeDefined());
  // Beside the chat, whose own request is also on screen, the dialog's request takes focus.
  await expect(
    world.probe.props.place.actions!.openRuntimeRequest(requestOf(elsewhere)),
  ).resolves.toEqual({ status: "completed" });
  const dialog = page.getByRole("dialog", { name: elsewhere.title });
  await expect.element(dialog.getByRole("group", { name: "Command approval" })).toBeFocused();
  await pressKeys("{Escape}");
  await expect.element(dialog).not.toBeAttached();

  const fullView = world.screen.getByRole("button", { name: "Full view" }).first();
  await fullView.click();
  await chatIs("covered");

  await expect(
    world.probe.props.place.actions!.openRuntimeRequest(requestOf(elsewhere)),
  ).resolves.toMatchObject({ status: "completed" });
  await expect.element(dialog).toBeVisible();
  // The world stays full underneath.
  await expect
    .element(world.screen.getByRole("button", { name: "Dock", includeHidden: true }).first())
    .toBeAttached();
  await pressKeys("{Escape}");
  await expect.element(dialog).not.toBeAttached();

  await expect(
    world.probe.props.place.actions!.openRuntimeRequest(requestOf(own)),
  ).resolves.toMatchObject({ status: "completed" });
  await expect.element(fullView).toBeVisible();
  expect(document.activeElement?.getAttribute("data-runtime-request-id")).toBe(
    requestOf(own).requestId,
  );
  expect(world.router.state.location.pathname).toBe(routeOf(own));
  world.oneScene();
});

it("does nothing for an action or a close kept from an earlier thread", async () => {
  const own = withRequest(first);
  const world = await openWorld(routeOf(second), { threads: [own, second] });
  await using _app = world.app;
  using _membership = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
    ({ threadIds }: { threadIds: ThreadId[] }) =>
      Effect.succeed(
        Object.fromEntries(threadIds.map((id) => [id, { title: id, projectId: PROJECT_ID }])),
      ),
  );
  const openResult = async () => {
    openCommandPalette({ query: "quay" });
    await page.getByRole("option", { name: /Build the quay/ }).click();
    await expect.element(world.screen.getByRole("heading", { name: "decision:7" })).toBeVisible();
  };
  await openResult();
  await world.standsAt(`${PROJECT_ID} here second`);
  await rs.waitFor(() => expect(world.probe.props.place.actions?.openSource).toBeDefined());
  const kept = world.probe.props.place.actions!;
  const { hand } = world.probe.props;
  if (hand.at !== "here") throw new Error("The result lost its thread");

  await world.open(own);
  await world.standsAt(`${PROJECT_ID} here first`);
  await openResult();
  await act(() => hand.result!.close());
  await expect.element(world.screen.getByRole("heading", { name: "decision:7" })).toBeVisible();

  const refused = { status: "refused", reason: "inactive" };
  const target = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: own.id };
  const request = {
    kind: "runtime-request",
    ...target,
    requestId: own.runtimeRequests!.at(-1)!.id,
  } as const;
  const digest = "a".repeat(64);
  const source = {
    kind: "workspace",
    ...target,
    path: "src/quay.ts",
    checkoutDigest: digest,
    sha256: digest,
  } as const;
  await expect(kept.openRuntimeRequest(request)).resolves.toEqual(refused);
  await expect(kept.openSource!(source)).resolves.toEqual(refused);
  // The same request opens for the thread that has it in hand now.
  await expect(world.probe.props.place.actions!.openRuntimeRequest(request)).resolves.toMatchObject(
    { status: "completed" },
  );
  const now = world.probe.props.hand;
  if (now.at !== "here") throw new Error("The result lost its thread");
  await act(() => now.result!.close());
  await expect
    .element(world.screen.getByRole("heading", { name: "decision:7" }))
    .not.toBeAttached();
  world.oneScene();
});

it("keeps a full view of a deleted thread as its project's page, and closes with its tab", async () => {
  const world = await openWorld(routeOf(first));
  await using _app = world.app;
  await world.openFromSidebar();
  await world.standsAt(`${PROJECT_ID} here first`);

  // Settings covers the chat. The same scene is there when it closes.
  await act(() => world.router.navigate({ to: "/settings/general" }));
  await expect.element(world.screen.getByTestId("stand")).not.toBeVisible();
  await world.open(first);
  await expect.element(world.screen.getByTestId("stand")).toBeVisible();
  world.oneScene();

  await world.screen.getByRole("button", { name: "Full view" }).first().click();
  await chatIs("covered");
  await act(() => publishFakeThreads([{ ...first, deleted: true }, second]));
  await world.standsAt(`${PROJECT_ID} none`);
  await rs.waitFor(() =>
    expect(world.router.state.location.pathname).toBe(`/extensions/${viewId}`),
  );
  world.oneScene();

  await world.open(second);
  await world.standsAt(`${PROJECT_ID} here second`);
  await chatIs("beside");
  const ref = scopeThreadRef(ENVIRONMENT_ID, second.id);
  const tab = `plugin-panel:${encodeURIComponent(viewId)}`;
  await act(() => useRightPanelStore.getState().closeSurface(ref, tab));
  await expect.element(world.screen.getByTestId("stand")).not.toBeVisible();
  // A closed view does not come along to the next thread.
  await act(() => publishFakeThreads([second, { ...first, id: ThreadId.make("third") }]));
  await world.open({ id: ThreadId.make("third") });
  await rs.waitFor(() =>
    expect(document.querySelector("[data-chat-column]")?.getAttribute("data-chat-thread-key")).toBe(
      `${ENVIRONMENT_ID}:third`,
    ),
  );
  await expect.element(world.screen.getByTestId("stand")).not.toBeVisible();
});

it("goes home from a project that is no longer listed, and lets go of an archived thread", async () => {
  const world = await openWorld(routeOf(first));
  await using _app = world.app;
  await world.openFromSidebar();
  await world.standsAt(`${PROJECT_ID} here first`);
  await world.screen.getByRole("button", { name: "Full view" }).first().click();
  await chatIs("covered");
  await act(() => world.probe.props.travel.go(other.id));
  await world.standsAt(`${other.id} elsewhere first`);
  await act(() => removeFakeProject(other.id));
  await world.standsAt(`${PROJECT_ID} here first`);
  await act(() => publishFakeThreads([{ ...first, archived: true }, second]));
  await world.standsAt(`${PROJECT_ID} none`);
  world.oneScene();
});

it("gives a thread pop-out its own scene and leaves the main window's alone", async () => {
  const world = await openWorld(routeOf(second));
  await using _app = world.app;
  await world.openFromSidebar();
  await world.standsAt(`${PROJECT_ID} here second`);
  const frame = document.createElement("iframe");
  frame.style.cssText = "width: 1200px; height: 800px;";
  document.body.appendChild(frame);
  const target = scopeThreadRef(ENVIRONMENT_ID, first.id);
  using _frame = {
    [Symbol.dispose]: () => {
      closeThreadPopout(target);
      frame.remove();
    },
  };
  using _window = rs.spyOn(window, "open").mockReturnValue(frame.contentWindow);
  await act(() => openThreadPopout(target, () => import("~/components/threadPopoutChat")));
  await act(() => useRightPanelStore.getState().openPluginPanel(target, viewId, TITLE));
  await rs.waitFor(() => expect(world.probe.mounts).toBe(2));
  const scenes = [...world.probe.canvases];
  expect(scenes.map((canvas) => canvas.ownerDocument)).toEqual([document, frame.contentDocument]);
  await act(() => closeThreadPopout(target));
  await rs.waitFor(() => expect(world.probe.unmounts).toBe(1));
  expect(scenes[0]!.isConnected).toBe(true);
  await world.standsAt(`${PROJECT_ID} here second`);
});

it.each([{ withoutView: undefined }, { withoutView: true }] as const)(
  "lists the screen once in every menu (without a view: $withoutView)",
  async ({ withoutView }) => {
    const world = await openWorld(routeOf(first), { ...(withoutView && { withoutView }) });
    await using _app = world.app;
    await rs.waitFor(() => expect(named(sidebar())).toHaveLength(1));
    await rs.waitFor(() => expect(details()).toHaveLength(1));

    await page.getByRole("combobox", { name: /^Projects/ }).click();
    const project = page.getByRole("option", { name: /render/ }).first();
    await project.click({ button: "right" });
    await rs.waitFor(() => expect(named(menu())).toHaveLength(1));
    await pressKeys("{Escape}{Escape}");
    await expect.element(page.getByRole("menu")).not.toBeAttached();

    // The right panel offers only what can stand beside the chat.
    const inPanel = withoutView ? 0 : 1;
    const ref = scopeThreadRef(ENVIRONMENT_ID, first.id);
    await act(() => useRightPanelStore.getState().show(ref));
    await expect.element(page.getByRole("group", { name: "Open a surface" })).toBeVisible();
    const launcher = within(document.body).getByRole("group", { name: "Open a surface" });
    expect(named(launcher)).toHaveLength(inPanel);
    await act(() => useRightPanelStore.getState().open(ref, "files"));
    await page.getByRole("button", { name: "Add panel surface" }).click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    expect(named(menu())).toHaveLength(inPanel);
    await pressKeys("{Escape}");
    await expect.element(page.getByRole("menu")).not.toBeAttached();

    // Without a view, a screen that only the sidebar lists is not in the palette.
    openCommandPalette({ query: TITLE });
    await expect.element(page.getByRole("dialog")).toBeVisible();
    if (!withoutView) await expect.element(page.getByRole("option", { name: TITLE })).toBeVisible();
    expect(named(within(document.body).getByRole("dialog"))).toHaveLength(inPanel);
    await pressKeys("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeAttached();
  },
);

const menu = () => within(document.body).getByRole("menu");

it.each([{ withoutView: undefined }, { withoutView: true }] as const)(
  "opens the screen once from Settings (without a view: $withoutView)",
  async ({ withoutView }) => {
    const world = await openWorld(
      `/settings/plugins/${release.pluginId}?project=${encodeURIComponent(PROJECT_KEY)}&machine=${ENVIRONMENT_ID}`,
      { ...(withoutView && { withoutView }) },
    );
    await using _app = world.app;
    const open = page.getByRole("button", { name: `Open ${TITLE}` });
    await expect.element(open).toBeEnabled();
    expect(within(document.body).getAllByRole("button", { name: `Open ${TITLE}` })).toHaveLength(1);
    await open.click();
    if (withoutView) await expect.element(page.getByRole("dialog")).toBeVisible();
    else {
      // No chat is on screen, so the view takes its own page.
      await world.standsAt(`${PROJECT_ID} none`);
      world.oneScene();
    }
  },
);
