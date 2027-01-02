/* oxlint-disable t3code/no-mock-soup-in-tests -- The hook reads the app's connection, grants and thread list, and its page is a native web view. The view's rules, the runtime host and the bridge are real. */
import { PLUGIN_RUNTIME_READY_DEADLINE_MS } from "@t3tools/client-runtime/pluginRuntime/host";
import { pluginScreenReleaseKey } from "@t3tools/client-runtime/pluginCatalog/screens";
import type { PluginRuntimeInbound } from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { ProjectNavigationProject } from "@t3tools/client-runtime/pluginRuntime/projectNavigation";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import type { ServerConfig } from "@t3tools/contracts/server";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { act, type ReactNode, type Ref, useImperativeHandle, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, rs } from "@rstest/core";

interface WebViewProps {
  readonly ref?: Ref<{ injectJavaScript: (script: string) => void; reload: () => void }>;
  readonly onMessage: (event: { nativeEvent: { data: string } }) => void;
  readonly source: { readonly uri: string };
  readonly onLoadStart: (event: { nativeEvent: { url: string } }) => void;
  readonly onError: () => void;
  readonly onContentProcessDidTerminate: () => void;
}

const native = rs.hoisted(() => ({
  web: null as WebViewProps | null,
  /** Every web view the app ever made. */
  pages: 0,
  injected: [] as string[],
  focused: true,
  registry: null as AtomRegistry.AtomRegistry | null,
  /** The one pending answer to a read of the page's, which ignores its abort. */
  settle: (_value: string): void => undefined,
  /** Inputs of the reads the app ran for its page. */
  ran: [] as unknown[],
  /** Threads the app opened for its page. */
  opened: [] as string[],
}));
const app = rs.hoisted(() => ({ atoms: null as ReturnType<typeof appAtoms> | null }));

rs.mock("react-native", () => ({
  View: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
  Platform: { OS: "ios" },
  StyleSheet: { absoluteFill: {} },
}));
rs.mock("react-native-webview", () => ({
  WebView: (props: WebViewProps) => {
    useState(() => (native.pages += 1));
    native.web = props;
    useImperativeHandle(props.ref, () => ({
      injectJavaScript: (script: string) => void native.injected.push(script),
      reload: () => undefined,
    }));
    return <i data-web-view="" />;
  },
}));
rs.mock("react-native-keyboard-controller", () => ({ useKeyboardState: () => 0 }));
rs.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
rs.mock("@react-navigation/native", () => ({ useIsFocused: () => native.focused }));
rs.mock("../../components/ui/useBarInset", () => ({
  useBarOverlap: () => 0,
  useContentBottomInset: () => 0,
}));
rs.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
rs.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
rs.mock("../../components/ui/Button", () => ({ Button: () => null }));
rs.mock("../../lib/appState", () => ({ useAppForeground: () => true }));
rs.mock("../../state/session", () => ({
  usePreparedConnection: () => useAtomValue(app.atoms!.connection),
  environmentSession: {
    transportSessionAtom: () => app.atoms!.session,
    sessionStateAtom: () => app.atoms!.auth,
  },
}));
rs.mock("../../state/server", () => ({
  serverEnvironment: { configValueAtom: () => app.atoms!.config },
}));
rs.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    stateAtom: ({ threadId }: { readonly threadId: string }) => app.atoms!.thread(threadId),
  },
}));
rs.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
rs.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: Atom.Atom<unknown>) => native.registry!.get(atom),
    subscribe: (atom: Atom.Atom<unknown>, listener: () => void) =>
      native.registry!.subscribe(atom, listener),
  },
}));
rs.mock("../../state/entities", () => ({ readThreadShell: () => ({ projectId: "p" }) }));
rs.mock("../../state/projects", () => ({
  environmentProjects: {
    get projectsAtom() {
      return app.atoms!.projects;
    },
  },
}));
rs.mock("./useFeatureBridge", () => ({
  invokeFeature: () => undefined,
  readFeatureBridgeContext: () => null,
}));
rs.mock("./usePluginRuntimeContributions", () => ({
  usePluginRuntimeSelection: () => ({
    status: "read",
    contributions: [
      {
        id: "acme/world/world",
        pluginId: "acme/world",
        releaseId: "1",
        surface: "screen.view",
        title: "world",
        order: 0,
      },
    ],
  }),
}));
rs.mock("./workspacePanels", () => ({ useWorkspacePanelMedia: () => ({}) }));
rs.mock("./useWorkspaceSurface", () => ({
  useWorkspaceSurface: (scope: Record<string, string>) => ({
    activity: {
      sourceThreadIds: [scope.threadId],
      snapshot: {
        scope: {
          environmentId: scope.environmentId,
          projectId: scope.projectId,
          threadId: scope.threadId,
        },
        status: "live",
        sequence: 1,
        actors: [],
        entries: [],
        truncated: false,
      },
    },
    attach: null,
    bridge: {
      context: {
        owner: scope,
        config: { environment: { environmentId: scope.environmentId }, featurePlugins: [] },
        canRead: true,
        canReadFiles:
          Option.exists(
          AsyncResult.value(native.registry!.get(app.atoms!.auth)),
          ({ scopes }) => scopes!.length > 1,
        ),
        canOperate: false,
      },
      handlers: {
        "feature.invoke": ({ input }: { readonly input: unknown }) => {
          native.ran.push(input);
          return new Promise((resolve) => {
            native.settle = (value) => resolve({ ok: true, value });
          });
        },
      },
    },
    canRead: true,
    canReadFiles: true,
    services: () => ({
      open: (to: { readonly threadId: string }) => native.opened.push(to.threadId) > 0,
    }),
  }),
}));

import {
  type ScreenWorld,
  useRoutedScreen,
  useScreenWorld,
  type WorldRoute,
} from "./useScreenWorld";

const environmentId = EnvironmentId.make("env");
const source = {
  pluginId: "acme/world",
  releaseId: "1",
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  generation: "g",
  operationVersion: "1",
};
const plugin = {
  ...source,
  available: true,
  operations: [{ localId: "survey", scope: "project", access: "read", version: "1" }],
  screens: [{ localId: "world", title: "Bramblewick", operationId: "survey", view: true }],
};
/** What the environment says of the plugin. A release that does not run has no generation. */
const configOf = (said: object = {}) =>
  ({
    environment: { environmentId, label: "Studio" },
    featurePlugins: [{ ...plugin, ...said }],
  }) as unknown as ServerConfig;
const projectOf = (id: string): ProjectNavigationProject => ({
  environmentId,
  id: ProjectId.make(id),
  title: id.toUpperCase(),
  workspaceRoot: `/${id}`,
  createdAt: "2027-01-01T00:00:00.000Z",
});
const signedIn = (...scopes: AuthSessionState["scopes"] & {}) =>
  AsyncResult.success({
    authenticated: true,
    sessionId: "phone",
    scopes,
  } as unknown as AuthSessionState);
const FULL = [AuthOrchestrationReadScope, AuthFilesystemReadScope];

/** What the app keeps of its environment: its connection, its grants, its projects and threads. */
function appAtoms() {
  return {
    connection: Atom.make(Option.some({ httpBaseUrl: "https://env.example/" })),
    session: Atom.make(AsyncResult.success(Option.some({ connection: 1 }))),
    auth: Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(signedIn(...FULL)),
    config: Atom.make(configOf()),
    projects: Atom.make<ReadonlyArray<ProjectNavigationProject>>([projectOf("p"), projectOf("q")]),
    thread: Atom.family((_id: string) =>
      Atom.make<EnvironmentThreadState>(EMPTY_ENVIRONMENT_THREAD_STATE).pipe(Atom.keepAlive),
    ),
  };
}
const route = (threadId: string): WorldRoute => ({
  environmentId,
  projectId: ProjectId.make("p"),
  pluginId: source.pluginId,
  releaseId: source.releaseId,
  generation: source.generation,
  screenId: "world",
  threadId: ThreadId.make(threadId),
});

const post = (message: unknown) =>
  act(async () => native.web!.onMessage({ nativeEvent: { data: JSON.stringify(message) } }));
/** What the app sent its page, decoded from the scripts it ran there. */
const delivered = () =>
  native.injected.map((script): PluginRuntimeInbound =>
    JSON.parse(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!)),
  );
/** Every state the page was told, by the kind of message that said so. */
const states = () =>
  delivered().flatMap((message) => {
    if (message._tag === "screenView") return [{ by: "screenView", state: message.state }];
    return message._tag === "mount" && message.mount.surface === "screen.view"
      ? [{ by: "mount", state: message.mount.state }]
      : [];
  });
/** The threads the page was told it stands with. */
const told = () =>
  states().flatMap(({ by, state: { hand } }) =>
    hand.at === "here" ? [`${by} ${hand.thread.threadId}`] : [],
  );
/** Where the page was last told the view stands. */
const stands = () => {
  const { hand, place } = states().at(-1)!.state;
  return hand.at === "none"
    ? `${place.projectId} none`
    : `${place.projectId} ${hand.at} ${hand.thread.threadId}`;
};
const asker = () => {
  const { hand, place } = states().at(-1)!.state;
  return { stay: place.stay, threadId: hand.at === "here" ? hand.thread.threadId : null };
};
let requests = 0;
/** Posts a call of the page's and returns how to read its answer, once there is one. */
const ask = async (method: string, params: unknown, asked = asker()) => {
  const id = ++requests;
  await post({ _tag: "request", id, method, params, asked });
  return () =>
    delivered().flatMap((message) =>
      message._tag === "response" && message.id === id ? [message.result] : [],
    )[0];
};
const read = (input: string) => ({
  identity: { pluginId: "acme/world", releaseId: "1", hostApiVersion: source.hostApiVersion },
  operation: { localId: "survey", version: "1", scope: "project", access: "read" },
  input,
  scope: { type: "project", environmentId, projectId: "p" },
});
const settle = (value: string) => act(async () => native.settle(value));
const CANCELLED = { ok: false, code: "cancelled" };
const load = async () => {
  await act(async () => native.web!.onLoadStart({ nativeEvent: { url: native.web!.source.uri } }));
  await post({ _tag: "ready" });
  await post({ _tag: "mounted" });
};
const draw = () => post({ _tag: "screenViewReady" });

async function open() {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  Object.assign(native, {
    web: null,
    pages: 0,
    injected: [],
    focused: true,
    registry,
    ran: [],
    opened: [],
  });
  const atoms = (app.atoms = appAtoms());
  let world: ScreenWorld;
  let text: string | null = null;
  const World = (props: Parameters<typeof useScreenWorld>[0]) => {
    world = useScreenWorld(props);
    return world.layer;
  };
  const Screen = (props: { readonly route: WorldRoute }) => {
    const routed = useRoutedScreen(props.route);
    text = routed.text;
    return routed.shown ? (
      <World
        key={pluginScreenReleaseKey(routed.shown.screen)}
        route={props.route}
        {...routed.shown}
      />
    ) : null;
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    rs.useRealTimers();
    rs.unstubAllGlobals();
  });
  const show = (threadId: string) =>
    act(async () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Screen route={route(threadId)} />
        </RegistryContext.Provider>,
      ),
    );
  await show("a");
  return {
    show,
    atoms,
    set: <A,>(atom: Atom.Writable<A>, value: A) => act(async () => registry.set(atom, value)),
    turn: (event: Parameters<ScreenWorld["turn"]>[0]) => act(async () => world.turn(event)),
    /** What the screen says in place of the world. */
    says: () => text ?? world.problem,
    shows: () => world.shown,
    sees: () => ({
      shown: world.shown,
      offered: world.offered,
      problem: world.problem,
      pages: native.pages,
      page: container.querySelector("[data-web-view]") !== null,
    }),
  };
}
const list = { shown: "list", offered: "list", problem: null, pages: 1, page: true };
const world = { ...list, shown: "world" };

it("shows the list until the world has drawn, and keeps that world under a chosen list", async () => {
  const phone = await open();
  expect(phone.sees()).toEqual(list);
  await load();
  expect(phone.sees()).toEqual(list);
  await draw();
  expect(phone.sees()).toEqual(world);
  await phone.turn("chooseList");
  expect(phone.sees()).toEqual({ ...list, offered: "world" });
  await phone.turn("chooseWorld");
  expect(phone.sees()).toEqual(world);
});

it("leaves a list the user touched in place when the world draws", async () => {
  const phone = await open();
  await load();
  await phone.turn("listUsed");
  await draw();
  expect(phone.sees()).toEqual({ ...list, offered: "world" });
});

it("tells the mounted page of another thread, and never mounts it again for one", async () => {
  const phone = await open();
  await load();
  await draw();
  await phone.show("b");
  expect(phone.sees()).toEqual(world);
  expect(told()).toEqual(["mount a", "screenView b"]);
});

it("says why a world could not load, over the list, and tries again in a fresh page", async () => {
  const phone = await open();
  await load();
  await act(async () => native.web!.onError());
  const problem = "Bramblewick couldn't load. Check that the plugin is running and try again.";
  expect(phone.sees()).toEqual({ ...list, offered: "world", problem, page: false });
  await phone.turn("retry");
  expect(phone.sees()).toEqual({ ...list, pages: 2 });
  await load();
  await draw();
  expect(phone.sees()).toEqual({ ...world, pages: 2 });
});

it("goes back to the list when the page's process ends, until the world has drawn again", async () => {
  const phone = await open();
  await load();
  await draw();
  await act(async () => native.web!.onContentProcessDidTerminate());
  await load();
  expect(phone.sees()).toEqual(list);
  await draw();
  expect(phone.sees()).toEqual(world);
});

it("gives up on a page that draws nothing in time, counting only time on screen", async () => {
  rs.useFakeTimers();
  const phone = await open();
  await load();
  native.focused = false;
  await phone.show("a");
  await act(async () => void rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS));
  expect(phone.sees()).toEqual(list);
  native.focused = true;
  await phone.show("a");
  await act(async () => void rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS));
  expect(phone.sees()).toMatchObject({ shown: "list", offered: "world", page: false });
  expect(phone.sees().problem).not.toBeNull();
});

it("answers nothing asked before its grants changed, and mounts a page for the new ones", async () => {
  const phone = await open();
  await load();
  await draw();
  const before = asker();
  const answer = await ask("feature.invoke", read("held"));
  expect({ ran: native.ran, answer: answer() }).toEqual({ ran: ["held"], answer: undefined });
  await phone.set(phone.atoms.auth, signedIn(AuthOrchestrationReadScope));
  await phone.show("a");
  await settle("late");
  expect(answer()).not.toEqual({ ok: true, value: "late" });
  expect(phone.sees()).toMatchObject({ pages: 2, page: true });
  await load();
  expect(asker()).toMatchObject({ threadId: "a" });
  expect(asker().stay).not.toBe(before.stay);
});

it("keeps its page over a new connection, and ends what the page asked over the earlier one", async () => {
  const phone = await open();
  await load();
  await draw();
  const before = asker();
  const answer = await ask("feature.invoke", read("held"));
  await phone.set(phone.atoms.session, AsyncResult.success(Option.some({ connection: 2 })));
  await settle("late");
  expect(answer()).toEqual(CANCELLED);
  expect(phone.sees()).toEqual(world);
  expect(asker().stay).not.toBe(before.stay);
  expect((await ask("feature.invoke", read("kept"), before))()).toEqual(CANCELLED);
  const current = await ask("feature.invoke", read("current"));
  await settle("new");
  expect(current()).toEqual({ ok: true, value: "new" });
  expect(native.ran).toEqual(["held", "current"]);
});

it("lets go of an archived thread, also while the view visits another project", async () => {
  const phone = await open();
  await load();
  const archived = {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    data: Option.some({ thread: { deletedAt: null, archivedAt: "2027-01-02T00:00:00.000Z" } }),
  } as unknown as EnvironmentThreadState;
  await ask("screenView.go", { projectId: "q" });
  expect(stands()).toBe("q elsewhere a");
  await phone.set(phone.atoms.thread("a"), archived);
  expect(stands()).toBe("q none");
  await phone.show("b");
  expect(stands()).toBe("p here b");
  await phone.set(phone.atoms.thread("b"), archived);
  expect(stands()).toBe("p none");
});

it("goes home when the project it visits is no longer listed", async () => {
  const phone = await open();
  await load();
  await ask("screenView.go", { projectId: "q" });
  await phone.set(phone.atoms.projects, [projectOf("p")]);
  expect(stands()).toBe("p here a");
});

it("runs no action its page kept from an earlier thread", async () => {
  const phone = await open();
  await load();
  const withA = asker();
  const resource = { kind: "runtime-request", environmentId, threadId: "a", requestId: "r" };
  const sha256 = "a".repeat(64);
  const location = {
    kind: "workspace",
    environmentId,
    projectId: "p",
    threadId: "a",
    path: "src/a.ts",
    checkoutDigest: sha256,
    sha256,
  };
  expect((await ask("workspace.openResource", { resource }))()).toEqual({ status: "completed" });
  await phone.show("b");
  for (const [method, params] of [
    ["workspace.openResource", { resource }],
    ["workspace.openSource", { location }],
    ["screenView.closeResult", {}],
  ] as const)
    expect((await ask(method, params, withA))()).toEqual(CANCELLED);
  expect(native.opened).toEqual(["a"]);
});

const startup = { status: "starting", phase: "activate", canRetry: false };
const notRunning = { available: false, generation: undefined };
/** The server stops, and the phone loses its connection. */
const stop = async (phone: Awaited<ReturnType<typeof open>>) => {
  await phone.set(phone.atoms.session, AsyncResult.success(Option.none<{ connection: number }>()));
  await phone.set(phone.atoms.connection, Option.none<{ httpBaseUrl: string }>());
};

it.each(["world", "list"] as const)(
  "brings the view back in its place, on the %s, when its server restarts",
  async (face) => {
    const phone = await open();
    await load();
    await draw();
    await ask("screenView.go", { projectId: "q" });
    if (face === "list") await phone.turn("chooseList");
    const { stay } = asker();

    await stop(phone);
    expect(phone.says()).toBe("Reconnecting…");
    expect(phone.shows()).toBe("list");
    await phone.set(phone.atoms.config, configOf({ ...notRunning, startup }));
    await phone.set(phone.atoms.connection, Option.some({ httpBaseUrl: "https://env.example/" }));
    await phone.set(phone.atoms.session, AsyncResult.success(Option.some({ connection: 2 })));
    expect(phone.says()).toBe("Still starting. It becomes available here when it is ready.");

    // Each start of a server runs the release as another generation.
    await phone.set(phone.atoms.config, configOf({ generation: "restarted" }));
    expect(phone.says()).toBeNull();
    await load();
    await draw();
    expect(phone.shows()).toBe(face);
    expect(stands()).toBe("q elsewhere a");
    expect(asker().stay).not.toBe(stay);
    expect(native.pages).toBe(2);
  },
);

it("says why a view is gone in words that help, and shows it again when it can", async () => {
  const phone = await open();
  await load();
  await phone.set(phone.atoms.config, configOf(notRunning));
  expect(phone.says()).toBe("Bramblewick isn't running on this environment.");
  await phone.set(phone.atoms.config, configOf({ generation: "again" }));
  expect(phone.says()).toBeNull();
  await phone.set(phone.atoms.config, configOf({ releaseId: "2", generation: "newer" }));
  expect(phone.says()).toBe("Ready. Reload to use it here.");
  await phone.set(phone.atoms.config, configOf());

  await stop(phone);
  const refusal = new EnvironmentAuthInvalidError({
    code: "auth_invalid",
    reason: "invalid_credential",
    traceId: "t",
  });
  await phone.set(
    phone.atoms.auth,
    AsyncResult.failure<AuthSessionState, unknown>(Cause.fail(refusal)),
  );
  expect(phone.says()).toBe("This device's access to Studio was revoked");
});
