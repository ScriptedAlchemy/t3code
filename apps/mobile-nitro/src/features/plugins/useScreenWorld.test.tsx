/* oxlint-disable t3code/no-mock-soup-in-tests -- The hook reads the app's connection, grants and thread list, and its page is a native web view. The view's rules, the runtime host and the bridge are real. */
import { RegistryContext } from "@effect/atom-react";
import { pluginScreenReleaseKey } from "@t3tools/client-runtime/pluginCatalog/screens";
import type { ProjectNavigationProject } from "@t3tools/client-runtime/pluginRuntime/projectNavigation";
import type { PluginRuntimeHandlers } from "@t3tools/client-runtime/pluginRuntime/host";
import type {
  PluginRuntimeInbound,
  PluginRuntimeMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import type { ServerConfig } from "@t3tools/contracts/server";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, type ReactNode, type Ref, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, rs } from "@rstest/core";
import { mSource } from "gt-i18n";

interface WebViewProps {
  readonly onAttach: (post: unknown, run: (script: string) => void) => () => void;
  readonly onMessage: (data: string) => void;
}

const app = rs.hoisted(() => ({
  web: null as WebViewProps | null,
  /** Every web view the app ever made. */
  pages: 0,
  injected: [] as string[],
  registry: null as AtomRegistry.AtomRegistry | null,
  atoms: null as ReturnType<typeof appAtoms> | null,
  /** Answers the one read the page waits for, which ignores its abort. */
  settle: (_value: string): void => undefined,
  /** Inputs of the reads the app ran for its page. */
  ran: [] as unknown[],
  /** Threads the app opened for its page. */
  opened: [] as string[],
  /** The installed client is from before `setAccessibilityHidden`. */
  olderClient: false,
}));

rs.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
rs.mock("nitro-ui-renderer", () => ({
  View: (props: {
    readonly children?: ReactNode;
    readonly ref?: Ref<HTMLDivElement>;
    readonly isUserInteractionEnabled?: boolean;
    readonly layout?: Partial<Record<"top" | "bottom" | "paddingTop" | "paddingBottom", number>>;
  }) => (
    <div
      ref={props.ref}
      data-touch={props.isUserInteractionEnabled ?? true}
      style={{
        paddingTop: (props.layout?.top ?? 0) + (props.layout?.paddingTop ?? 0),
        paddingBottom: (props.layout?.bottom ?? 0) + (props.layout?.paddingBottom ?? 0),
      }}
    >
      {props.children}
    </div>
  ),
  Text: () => null,
}));
rs.mock("../../ui/WebView.tsx", () => ({
  WebView: (props: WebViewProps) => {
    useState(() => (app.pages += 1));
    app.web = props;
    const { onAttach } = props;
    useLayoutEffect(() => onAttach(null, (script) => void app.injected.push(script)), [onAttach]);
    return <i />;
  },
}));
rs.mock("../../ui/ActivityIndicator.tsx", () => ({ ActivityIndicator: () => null }));
rs.mock("../../ui/bottomInsets.ts", () => ({
  useBottomInset: () => 34,
}));
rs.mock("../../ui/safeArea.ts", () => ({
  useSafeArea: (...edges: ReadonlyArray<string>) => ({ top: edges.includes("top") ? 116 : 0 }),
}));
rs.mock("app-t3uikit", () => ({
  T3UIKit: class {
    get setAccessibilityHidden() {
      if (app.olderClient) return undefined;
      return (view: HTMLElement, hidden: boolean) => view.toggleAttribute("data-unread", hidden);
    }
  },
}));
rs.mock("../../platform/native.ts", () => ({}));
rs.mock("../../ui/theme.ts", () => ({ useAppearance: () => "dark", useTheme: () => ({}) }));
rs.mock("../forge/ForgeUI.tsx", () => ({ TextButton: () => null }));
rs.mock("../../i18n/messages.ts", () => ({
  m: mSource,
  useLocale: () => "en",
  useMessages: () => mSource,
}));
rs.mock("../../lib/screenState.ts", () => ({
  useAppForeground: () => true,
  useIsFocused: () => true,
}));
rs.mock("../../state/registry.ts", () => ({
  appAtomRegistry: {
    get: (atom: Atom.Atom<unknown>) => app.registry!.get(atom),
    subscribe: (atom: Atom.Atom<unknown>, listener: () => void) =>
      app.registry!.subscribe(atom, listener),
  },
}));
rs.mock("../../state/server.ts", () => ({
  environmentSession: {
    preparedConnectionValueAtom: () => app.atoms!.connection,
    transportSessionAtom: () => app.atoms!.session,
    sessionStateAtom: () => app.atoms!.auth,
  },
  serverEnvironment: { configValueAtom: () => app.atoms!.config },
}));
rs.mock("../../state/threads.ts", () => ({
  environmentProjects: {
    get projectsAtom() {
      return app.atoms!.projects;
    },
  },
  environmentThreadDetails: {
    stateAtom: ({ threadId }: { readonly threadId: string }) => app.atoms!.thread(threadId),
  },
  environmentThreadShells: { threadShellAtom: () => app.atoms!.shell },
}));
rs.mock("./useFeatureBridge.ts", () => ({
  invokeFeature: () => undefined,
  readFeatureBridgeContext: () => null,
}));
rs.mock("./usePluginRuntimeContributions.ts", () => ({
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
rs.mock("./workspacePanels.ts", () => ({ useWorkspacePanelMedia: () => ({}) }));
rs.mock("./useWorkspaceSurface.ts", () => ({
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
        canReadFiles: true,
        canOperate: false,
      },
      handlers: {
        "feature.invoke": ({ input }: { readonly input: unknown }) => {
          app.ran.push(input);
          return new Promise((resolve) => {
            app.settle = (value) => resolve({ ok: true, value });
          });
        },
      },
    },
    canRead: true,
    canReadFiles: true,
    services: () => ({
      open: (to: { readonly threadId: string }) => app.opened.push(to.threadId) > 0,
    }),
  }),
}));

import { PluginRuntimeView } from "./PluginRuntimeView.tsx";
import {
  type ScreenWorld,
  useRoutedScreen,
  useScreenWorld,
  type WorldRoute,
} from "./useScreenWorld.tsx";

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
const routeTo = (threadId: string): WorldRoute => ({
  environmentId,
  projectId: ProjectId.make("p"),
  pluginId: source.pluginId,
  releaseId: source.releaseId,
  generation: source.generation,
  screenId: "world",
  threadId: ThreadId.make(threadId),
});
const projectOf = (id: string): ProjectNavigationProject => ({
  environmentId,
  id: ProjectId.make(id),
  title: id.toUpperCase(),
  workspaceRoot: `/${id}`,
  createdAt: "2027-01-01T00:00:00.000Z",
});
const signedIn = (...scopes: ReadonlyArray<string>) =>
  AsyncResult.success({
    authenticated: true,
    sessionId: "phone",
    scopes,
  } as unknown as AuthSessionState);

function appAtoms() {
  return {
    connection: Atom.make(Option.some({ httpBaseUrl: "https://env.example/" })),
    session: Atom.make(AsyncResult.success(Option.some({ connection: 1 }))),
    auth: Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
      signedIn("orchestration:read", "filesystem:read"),
    ),
    config: Atom.make(configOf()),
    projects: Atom.make<ReadonlyArray<ProjectNavigationProject>>([projectOf("p"), projectOf("q")]),
    shell: Atom.make({ projectId: "p" }),
    thread: Atom.family((_id: string) =>
      Atom.make<EnvironmentThreadState>(EMPTY_ENVIRONMENT_THREAD_STATE).pipe(Atom.keepAlive),
    ),
  };
}

const post = (message: unknown) => act(async () => app.web!.onMessage(JSON.stringify(message)));
/** What the app sent its page, decoded from the scripts it ran there. */
const delivered = () =>
  app.injected.map((script): PluginRuntimeInbound =>
    JSON.parse(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!)),
  );
/** Where the page was last told the view stands. */
const standing = () =>
  delivered()
    .flatMap((message) =>
      message._tag === "screenView"
        ? [message.state]
        : message._tag === "mount" && message.mount.surface === "screen.view"
          ? [message.mount.state]
          : [],
    )
    .at(-1)!;
const stands = () => {
  const { hand, place } = standing();
  return hand.at === "none"
    ? `${place.projectId} none`
    : `${place.projectId} ${hand.at} ${hand.thread.threadId}`;
};
const asker = () => {
  const { hand, place } = standing();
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
const settle = (value: string) => act(async () => app.settle(value));
const CANCELLED = { ok: false, code: "cancelled" };
const load = async () => {
  await post({ _tag: "ready" });
  await post({ _tag: "mounted" });
};

/** The room left around the web view by every layer it is in. */
const room = (container: HTMLElement) => {
  const left = { top: 0, bottom: 0 };
  for (let at = container.querySelector("i")!.parentElement!; at !== container;) {
    left.top += Number.parseFloat(at.style.paddingTop);
    left.bottom += Number.parseFloat(at.style.paddingBottom);
    at = at.parentElement!;
  }
  return left;
};

async function open({ olderClient = false } = {}) {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const atoms = appAtoms();
  Object.assign(app, {
    web: null,
    pages: 0,
    injected: [],
    registry,
    atoms,
    ran: [],
    opened: [],
    olderClient,
  });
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
    rs.unstubAllGlobals();
  });
  const show = (threadId: string) =>
    act(async () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Screen route={routeTo(threadId)} />
        </RegistryContext.Provider>,
      ),
    );
  await show("a");
  await load();
  return {
    show,
    atoms,
    registry,
    container,
    turn: (event: Parameters<ScreenWorld["turn"]>[0]) => act(async () => world.turn(event)),
    shown: () => world.shown,
    /** What the screen says in place of the world. */
    says: () => text ?? world.problem,
    set: <A,>(atom: Atom.Writable<A>, value: A) => act(async () => registry.set(atom, value)),
  };
}

it("answers nothing asked before its grants changed, and mounts a page for the new ones", async () => {
  const phone = await open();
  const before = asker();
  const answer = await ask("feature.invoke", read("held"));
  expect({ ran: app.ran, answer: answer() }).toEqual({ ran: ["held"], answer: undefined });
  await phone.set(phone.atoms.auth, signedIn("orchestration:read"));
  await settle("late");
  expect(answer()).not.toEqual({ ok: true, value: "late" });
  expect(app.pages).toBe(2);
  await load();
  expect(asker().stay).not.toBe(before.stay);
});

it("keeps its page over a new connection, and ends what the page asked over the earlier one", async () => {
  const phone = await open();
  const before = asker();
  const answer = await ask("feature.invoke", read("held"));
  await phone.set(phone.atoms.session, AsyncResult.success(Option.some({ connection: 2 })));
  await settle("late");
  expect(answer()).toEqual(CANCELLED);
  expect(app.pages).toBe(1);
  expect(asker().stay).not.toBe(before.stay);
  expect((await ask("feature.invoke", read("kept"), before))()).toEqual(CANCELLED);
  expect(app.ran).toEqual(["held"]);
});

it("lets go of an archived thread, also while the view visits another project", async () => {
  const phone = await open();
  await ask("screenView.go", { projectId: "q" });
  expect(stands()).toBe("q elsewhere a");
  await phone.set(phone.atoms.thread("a"), {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    data: Option.some({ thread: { deletedAt: null, archivedAt: "2027-01-02T00:00:00.000Z" } }),
  } as unknown as EnvironmentThreadState);
  expect(stands()).toBe("q none");
});

it("goes home when the project it visits is no longer listed", async () => {
  const phone = await open();
  await ask("screenView.go", { projectId: "q" });
  await phone.set(phone.atoms.projects, [projectOf("p")]);
  expect(stands()).toBe("p here a");
});

it("runs no action its page kept from an earlier thread", async () => {
  const phone = await open();
  const withA = asker();
  const resource = { kind: "runtime-request", environmentId, threadId: "a", requestId: "r" };
  expect((await ask("workspace.openResource", { resource }))()).toEqual({ status: "completed" });
  await phone.show("b");
  expect((await ask("workspace.openResource", { resource }, withA))()).toEqual(CANCELLED);
  expect((await ask("screenView.closeResult", {}, withA))()).toEqual(CANCELLED);
  expect(app.opened).toEqual(["a"]);
});

it("starts below the bar, draws to the screen's bottom edge, and is read out only while shown", async () => {
  const phone = await open();
  const unread = () => phone.container.querySelector("[data-unread] i") !== null;
  expect(room(phone.container)).toEqual({ top: 116, bottom: 0 });
  expect(unread()).toBe(true);
  await post({ _tag: "screenViewReady" });
  expect(unread()).toBe(false);
  await phone.turn("chooseList");
  expect(unread()).toBe(true);
});

it("covers a live view in a client too old to hide it from assistive technology", async () => {
  const phone = await open({ olderClient: true });
  const takesTouch = () => phone.container.querySelector('[data-touch="false"] i') === null;
  await post({ _tag: "screenViewReady" });
  expect({ shown: phone.shown(), takesTouch: takesTouch() }).toEqual({
    shown: "world",
    takesTouch: true,
  });
  await phone.turn("chooseList");
  expect({ shown: phone.shown(), takesTouch: takesTouch() }).toEqual({
    shown: "list",
    takesTouch: false,
  });
  expect(app.pages).toBe(1);
});

it("leaves room for the bar and home indicator once around a plugin's full page", async () => {
  const phone = await open();
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => act(() => root.unmount()));
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={phone.registry}>
        <PluginRuntimeView
          environmentId={environmentId}
          mount={{ surface: "workspace.panel" } as PluginRuntimeMount}
          handlers={{} as PluginRuntimeHandlers}
          label="Panel"
        />
      </RegistryContext.Provider>,
    ),
  );
  expect(room(container)).toEqual({ top: 116, bottom: 34 });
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
    await post({ _tag: "screenViewReady" });
    await ask("screenView.go", { projectId: "q" });
    if (face === "list") await phone.turn("chooseList");
    const { stay } = asker();

    await stop(phone);
    expect(phone.says()).toBe("Reconnecting…");
    expect(phone.shown()).toBe("list");
    await phone.set(phone.atoms.config, configOf({ ...notRunning, startup }));
    await phone.set(phone.atoms.connection, Option.some({ httpBaseUrl: "https://env.example/" }));
    await phone.set(phone.atoms.session, AsyncResult.success(Option.some({ connection: 2 })));
    expect(phone.says()).toBe("Still starting. It becomes available here when it is ready.");

    // Each start of a server runs the release as another generation.
    await phone.set(phone.atoms.config, configOf({ generation: "restarted" }));
    expect(phone.says()).toBeNull();
    await load();
    await post({ _tag: "screenViewReady" });
    expect(phone.shown()).toBe(face);
    expect(stands()).toBe("q elsewhere a");
    expect(asker().stay).not.toBe(stay);
    expect(app.pages).toBe(2);
  },
);

it("says why a view is gone in words that help, and shows it again when it can", async () => {
  const phone = await open();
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
