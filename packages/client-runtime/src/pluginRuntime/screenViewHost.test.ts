import type { ActivitySnapshot } from "@t3tools/plugin-api/activity";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@rstest/core";

import { capabilityHandlers } from "./capabilities.ts";
import { createPluginRuntimeClient } from "./client.ts";
import type { FeatureBridgeContext, FeatureInvokeParams } from "./featureBridge.ts";
import { createPluginRuntimeHost } from "./host.ts";
import { bindProjectAccess, type ProjectNavigationProject } from "./projectNavigation.ts";
import { pluginRuntimeDelivery, type ScreenViewState } from "./protocol.ts";
import { advanceScreenView, CLOSED_SCREEN_VIEW } from "./screenView.ts";
import { viewOwner } from "./screenViewBridgeRules.ts";
import {
  admittedScreenView,
  bridgedProjectReads,
  screenViewMount,
  screenViewState,
} from "./screenViewHost.ts";
import type { ThreadConversation, ViewEvent } from "./screenViewRules.ts";
import type { WorkspaceResourceDestination } from "./workspacePanel.ts";

const environmentId = EnvironmentId.make("env");
const place = (id: string) => ({ environmentId, projectId: ProjectId.make(id) });
const thread = (id: string, project: string): ThreadConversation => ({
  kind: "thread",
  ...place(project),
  threadId: ThreadId.make(id),
});
const a = thread("a", "p");
const b = thread("b", "q");
const project = (id: string): ProjectNavigationProject => ({
  environmentId,
  id: ProjectId.make(id),
  title: `Project ${id}`,
  workspaceRoot: `/work/${id}`,
  createdAt: "2026-01-01T00:00:00.000Z",
});
const release = { pluginId: "acme/world", releaseId: "1" };
const identity = { ...release, hostApiVersion: "1" };
const read = { localId: "survey", version: "1", scope: "project", access: "read" } as const;
const reading = (projectId: string, overrides: Partial<FeatureInvokeParams> = {}) =>
  ({
    identity,
    operation: read,
    input: projectId,
    scope: { type: "project", ...place(projectId) },
    ...overrides,
  }) as FeatureInvokeParams;
const work = (of: ThreadConversation, title = "work"): ActivitySnapshot => ({
  scope: { environmentId, projectId: of.projectId, threadId: of.threadId },
  status: "live",
  sequence: 1,
  actors: [{ id: "agent", label: title, environmentId, sourceThreadId: of.threadId }],
  entries: [],
  truncated: false,
});
const request = (threadId: string, projectId?: string) => ({
  kind: "runtime-request" as const,
  environmentId,
  threadId,
  requestId: "ask",
  ...(projectId === undefined ? {} : { projectId }),
});
const CANCELLED = { ok: false, code: "cancelled" };

/** A phone with the view open beside thread `a`, and its page, joined as the web view joins them. */
function phone() {
  let view = CLOSED_SCREEN_VIEW;
  const grants = { canRead: true, canReadFiles: true, canOperate: false };
  const state = {
    projects: [project("p"), project("q")] as ReadonlyArray<ProjectNavigationProject>,
    activity: work(a) as ActivitySnapshot | null,
    grants,
  };
  const context = (): FeatureBridgeContext => ({
    owner: { environmentId, projectId: null, threadId: null },
    config: {
      environment: { environmentId },
      featurePlugins: [
        { ...identity, available: true, generation: "g", operations: [read] },
      ] as unknown as FeatureBridgeContext["config"]["featurePlugins"],
    },
    ...state.grants,
  });
  const reads: string[] = [];
  const held: Array<(value: unknown) => void> = [];
  const invoke = (params: FeatureInvokeParams) => {
    reads.push(String(params.input));
    return params.input === "hold"
      ? new Promise<never>((resolve) => held.push(resolve as (value: unknown) => void))
      : Promise.resolve({ ok: true as const, value: params.input });
  };
  const access = bindProjectAccess({
    environmentId,
    entry: release,
    readProjects: () => state.projects,
    isCurrent: () => true,
    projectReads: bridgedProjectReads({ context, invoke }),
    subscribeChanges: () => () => {},
  });
  access.mount();
  const opened: WorkspaceResourceDestination[] = [];
  const closed: string[] = [];
  const current = () =>
    screenViewState({
      view,
      projects: access.projects.getSnapshot(),
      activity: state.activity,
      attach: { maxBytes: 1024 },
      canReadFiles: state.grants.canReadFiles,
      feature: context(),
    });
  const advance = (...events: ReadonlyArray<ViewEvent>) => {
    for (const event of events) view = advanceScreenView(view, event);
  };
  advance({ type: "open", place: place("p"), beside: a, size: "full" }, { type: "show" });
  // Reading the list discloses it, so a phone builds a state only to send it.
  let sent = current()!;
  const mount = screenViewMount({ contributionId: "acme/world/world", release, state: sent })!;
  let client: ReturnType<typeof createPluginRuntimeClient>;
  let trips = 0;
  const ready: string[] = [];
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => ({
      "feature.invoke": (params) => invoke(params),
      ...capabilityHandlers(
        { ...mount, state: sent },
        {
          workspace: {
            access: () => ({
              sourceThreadIds: [state.activity?.scope.threadId ?? ""],
              canReadFiles: state.grants.canReadFiles,
              projectOf: (id) => ({ a: "p", b: "q", c: "p", far: "r" })[id] ?? null,
            }),
            open: (destination) => (opened.push(destination), true),
            readFile: async () => ({ text: "file", truncated: false }),
          },
          screenView: {
            access,
            go: (to) => {
              advance({ type: "go", to: to.projectId, trip: ++trips });
              update();
              advance({ type: "arrive", trip: trips });
              update();
              return { status: "completed" };
            },
            closeResult: () => {
              closed.push("result");
              advance({ type: "closeResult" });
              update();
            },
          },
        },
      ),
    }),
    send: (message) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
    onScreenViewReady: () => ready.push("ready"),
  });
  const update = () => host.updateScreenView((sent = current()!));
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  let mounts = 0;
  let shown: ScreenViewState | null = null;
  client.onMount((message) => {
    mounts++;
    if (message.mount.surface === "screen.view") shown = message.mount.state;
  });
  client.onView((next) => (shown = next));
  client.post({ _tag: "ready" });
  /** A call the plugin makes where its page says it stands, or as an owner it kept. */
  const ask = (
    method: Parameters<typeof client.request>[0],
    params: unknown,
    asked = viewOwner(shown!),
  ) =>
    client.request(method, params as never, undefined, undefined, {
      stay: asked.stay,
      threadId: asked.threadId,
    });
  return {
    host,
    client,
    state,
    reads,
    held,
    opened,
    closed,
    ready,
    ask,
    current,
    mounts: () => mounts,
    shown: () => shown!,
    move: (...events: ReadonlyArray<ViewEvent>) => {
      advance(...events);
      return update();
    },
  };
}
const travelsTo = (id: string, trip = 100): ReadonlyArray<ViewEvent> => [
  { type: "go", to: ProjectId.make(id), trip },
  { type: "arrive", trip },
];

describe("a screen view on a phone", () => {
  it("tells its one page of every new place, thread and trip, and mounts a reload with the latest", () => {
    const at = phone();
    expect(at.shown()).toMatchObject({
      place: { projectId: "p" },
      hand: { at: "here", thread: { threadId: "a", projectId: "p" }, activity: work(a) },
      movingTo: null,
      projects: [{ projectId: "p" }, { projectId: "q" }],
    });
    const { scene, place: first } = at.shown();
    at.move({ type: "go", to: ProjectId.make("q"), trip: 1 });
    expect(at.shown()).toMatchObject({ place: first, movingTo: "q" });
    at.move({ type: "arrive", trip: 1 });
    expect(at.shown()).toMatchObject({
      place: { projectId: "q" },
      hand: { at: "elsewhere", thread: { threadId: "a", projectId: "p" } },
      movingTo: null,
    });
    expect(at.shown().place.stay).not.toBe(first.stay);
    at.state.activity = work(b);
    at.move({ type: "select", conversation: b, size: "full" });
    expect(at.shown().hand).toMatchObject({ at: "here", thread: { threadId: "b" } });
    expect(at.shown()).toEqual(at.current());
    expect({ mounts: at.mounts(), scene: at.shown().scene }).toEqual({ mounts: 1, scene });

    at.client.post({ _tag: "ready" });
    expect({ mounts: at.mounts(), shown: at.shown() }).toEqual({ mounts: 2, shown: at.current() });
  });

  it("refuses an update for a revoked scene, which needs a new page", () => {
    const at = phone();
    const before = at.shown();
    expect(at.move({ type: "revoke" })).toBe(false);
    expect(at.shown()).toEqual(before);
    expect(at.current()!.scene).not.toBe(before.scene);
  });

  it("answers a call of an earlier place as cancelled at once, and never runs it in the new one", async () => {
    const at = phone();
    const old = viewOwner(at.shown());
    const running = at.ask("feature.invoke", { ...reading("p"), input: "hold" });
    expect(at.reads).toEqual(["hold"]);
    at.move(...travelsTo("q"));
    // The handler ignored its abort and is still running.
    expect(await running).toEqual(CANCELLED);
    at.held[0]!({ ok: true, value: "late" });
    for (const [method, params] of [
      ["feature.invoke", { ...reading("q"), input: "late read" }],
      ["screenView.go", { projectId: "p" }],
      ["workspace.openResource", { resource: request("a") }],
    ] as const)
      expect(await at.ask(method, params, old)).toEqual(CANCELLED);
    expect(at.reads).toEqual(["hold"]);
    expect(at.opened).toEqual([]);
    expect(at.shown().place.projectId).toBe("q");
    // A page that does not say who asks is never trusted to mean the current place.
    expect(await at.client.request("screenView.go", { projectId: "p" })).toEqual(CANCELLED);
  });

  it("keeps a call across a change that leaves its place and thread", async () => {
    const at = phone();
    const running = at.ask("feature.invoke", { ...reading("p"), input: "hold" });
    at.move({ type: "go", to: ProjectId.make("q"), trip: 1 });
    at.host.activity(work(a, "more"));
    at.held[0]!({ ok: true, value: "done" });
    expect(await running).toEqual({ ok: true, value: "done" });
  });

  it("ends a thread's call when another thread is taken in the same project", async () => {
    const at = phone();
    const running = at.ask("feature.invoke", { ...reading("p"), input: "hold" });
    at.move({ type: "select", conversation: thread("c", "p"), size: "full" });
    expect(await running).toEqual(CANCELLED);
  });

  it("judges each call by where the view stands now, not by its mount", async () => {
    const at = phone();
    const file = { kind: "file", environmentId, threadId: "a", path: "src/a.ts" };
    expect(await at.ask("workspace.readResource", { resource: file })).toMatchObject({ ok: true });
    at.move(...travelsTo("q"));
    const forbidden = { ok: false, code: "forbidden" };
    // The thread stayed behind, so its tools did too.
    expect(await at.ask("workspace.readResource", { resource: file })).toEqual(forbidden);
    at.state.grants = { ...at.state.grants, canRead: false };
    at.state.projects = [project("q")];
    at.move();
    expect(await at.ask("screenView.go", { projectId: "p" })).toEqual(forbidden);
    const other = { ...identity, pluginId: "acme/other" };
    expect(await at.ask("feature.invoke", reading("q", { identity: other }))).toEqual(forbidden);
    expect(await at.ask("view.setPreference", { pluginId: "acme/world", key: "k" })).toEqual(
      forbidden,
    );
  });

  it("travels to a listed project, tells the trip it arrived, and refuses a replaced one", async () => {
    const at = phone();
    expect(await at.ask("screenView.go", { projectId: "q" })).toEqual({ status: "completed" });
    expect(at.shown()).toMatchObject({ place: { projectId: "q" }, movingTo: null });
    expect(at.mounts()).toBe(1);
    at.state.projects = [{ ...project("p"), workspaceRoot: "/work/other" }, project("q")];
    expect(await at.ask("screenView.go", { projectId: "p" })).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    expect(at.shown().place.projectId).toBe("q");
  });

  it("reads another listed project by the rule web uses, without moving", async () => {
    const at = phone();
    expect(await at.ask("screenView.readProject", reading("q"))).toEqual({ ok: true, value: "q" });
    expect(at.shown().place.projectId).toBe("p");
    const refused = { ok: false, code: "invalid-scope", retryable: false };
    const old = { ...identity, releaseId: "0" };
    expect(await at.ask("screenView.readProject", reading("q", { identity: old }))).toEqual(
      refused,
    );
    expect(await at.ask("screenView.readProject", reading("elsewhere"))).toEqual({
      ok: false,
      code: "forbidden",
    });
    at.state.grants = { ...at.state.grants, canReadFiles: false };
    expect(await at.ask("screenView.readProject", reading("q"))).toEqual(refused);
    expect(at.reads).toEqual(["q"]);
  });

  it("opens a pending request in its thread, of this project or a listed one", async () => {
    const at = phone();
    at.move(...travelsTo("q"));
    const open = (resource: unknown) => at.ask("workspace.openResource", { resource });
    expect(await open(request("b"))).toEqual({ status: "completed" });
    expect(await open(request("a", "p"))).toEqual({ status: "completed" });
    expect(at.opened).toEqual([
      { kind: "thread", environmentId, threadId: "b", requestId: "ask" },
      { kind: "thread", environmentId, threadId: "a", requestId: "ask" },
    ]);
    const mismatch = { status: "refused", reason: "scope-mismatch" };
    // A thread of another project, a project not listed, and a thread the phone does not know.
    for (const resource of [request("a"), request("far", "r"), request("unknown")])
      expect(await open(resource)).toEqual(mismatch);
  });

  it("shows only the activity of the thread in hand", () => {
    const at = phone();
    at.host.activity(work(a, "newer"));
    expect(at.shown().hand).toMatchObject({ activity: work(a, "newer") });
    at.host.activity(work(b));
    expect(at.shown().hand).toMatchObject({ activity: work(a, "newer") });
    // The next thread's activity has not loaded yet.
    at.move({ type: "select", conversation: thread("c", "p"), size: "full" });
    expect(at.shown().hand).toMatchObject({
      thread: { threadId: "c" },
      activity: { scope: { threadId: "c" }, status: "synchronizing", actors: [] },
    });
  });

  it("carries a result while its thread is here, and closes it on request", async () => {
    const at = phone();
    at.move({ type: "showResult", conversation: a, resultKey: "decision:1", size: "full" });
    expect(at.shown().hand).toMatchObject({ resultKey: "decision:1" });
    expect(await at.ask("screenView.closeResult", {})).toEqual({ status: "completed" });
    expect(at.closed).toEqual(["result"]);
    expect(at.shown().hand).not.toHaveProperty("resultKey");
    // A route can carry anything. A key the bridge cannot take leaves the view open without it.
    at.move({ type: "showResult", conversation: a, resultKey: "not a key", size: "full" });
    expect(at.current()!.hand).not.toHaveProperty("resultKey");
  });

  it("reports that the plugin drew once for each page load", () => {
    const at = phone();
    at.client.post({ _tag: "screenViewReady" });
    at.client.post({ _tag: "screenViewReady" });
    expect(at.ready).toEqual(["ready"]);
    at.client.post({ _tag: "ready" });
    at.client.post({ _tag: "screenViewReady" });
    expect(at.ready).toEqual(["ready", "ready"]);
  });

  it("gives an unsent draft no thread, and a hidden view no state", () => {
    const at = phone();
    at.move({
      type: "select",
      conversation: { kind: "draft", ...place("p"), draftId: "d" },
      size: "full",
    });
    expect(at.shown().hand).toEqual({ at: "none" });
    const closed = { view: CLOSED_SCREEN_VIEW, projects: [], activity: null, attach: null };
    expect(screenViewState({ ...closed, canReadFiles: true })).toBeNull();
  });
});

it("hosts a screen's live view only from the running release that serves it", () => {
  const source = { ...identity, generation: "g", operationVersion: "1" };
  const screen = { localId: "world", view: true as const, source };
  const running = (change: object = {}) =>
    ({
      environment: { environmentId },
      featurePlugins: [{ ...source, available: true, operations: [], ...change }],
    }) as unknown as Parameters<typeof admittedScreenView>[0];
  const serves = (views: ReadonlyArray<string>, releaseId = "1") =>
    views.map((localId) => ({
      id: `acme/world/${localId}`,
      pluginId: "acme/world",
      releaseId,
      surface: "screen.view" as const,
      title: localId,
      order: 0,
    }));
  const served = serves(["world"]);
  expect(admittedScreenView(running(), "env", served, screen)).toEqual(served[0]);
  for (const refused of [
    admittedScreenView(running(), "env", serves(["other"]), screen),
    admittedScreenView(running(), "env", serves(["world"], "2"), screen),
    admittedScreenView(running({ generation: "later" }), "env", served, screen),
    admittedScreenView(running(), "elsewhere", served, screen),
    admittedScreenView(running(), "env", served, { localId: "world", source }),
  ])
    expect(refused).toBeNull();
});
