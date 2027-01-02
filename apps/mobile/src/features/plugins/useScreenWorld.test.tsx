/* oxlint-disable t3code/no-mock-soup-in-tests -- The hook reads the app's connection, grants and thread list, and its page is a native web view. The view's rules, the runtime host and the bridge are real. */
import { PLUGIN_RUNTIME_READY_DEADLINE_MS } from "@t3tools/client-runtime/pluginRuntime/host";
import type { PluginScreen } from "@t3tools/client-runtime/pluginCatalog/screens";
import type { PluginRuntimeInbound } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Option from "effect/Option";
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
}));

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
  usePreparedConnection: () => Option.some({ httpBaseUrl: "https://env.example/" }),
}));
rs.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
rs.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: () => [
      {
        environmentId: "env",
        id: "p",
        title: "P",
        workspaceRoot: "/p",
        createdAt: "2027-01-01T00:00:00.000Z",
      },
    ],
    subscribe: () => () => undefined,
  },
}));
rs.mock("../../state/entities", () => ({ readThreadShell: () => null }));
rs.mock("../../state/projects", () => ({ environmentProjects: { projectsAtom: {} } }));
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
    bridge: { context: undefined, handlers: {} },
    canRead: true,
    canReadFiles: true,
    services: () => ({}),
  }),
}));

import { type ScreenWorld, useScreenWorld, type WorldRoute } from "./useScreenWorld";

const environmentId = EnvironmentId.make("env");
const source = {
  pluginId: "acme/world",
  releaseId: "1",
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  generation: "g",
  operationVersion: "1",
};
const screen = { localId: "world", title: "Bramblewick", view: true, source } as PluginScreen;
const config = {
  environment: { environmentId },
  featurePlugins: [{ ...source, available: true, operations: [] }],
} as unknown as ServerConfig;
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
/** The threads the page was told it stands with, by the kind of message that said so. */
const told = () =>
  delivered().flatMap((message) => {
    const state =
      message._tag === "screenView"
        ? message.state
        : message._tag === "mount" && message.mount.surface === "screen.view"
          ? message.mount.state
          : null;
    return state?.hand.at === "here" ? [`${message._tag} ${state.hand.thread.threadId}`] : [];
  });
const load = async () => {
  await act(async () => native.web!.onLoadStart({ nativeEvent: { url: native.web!.source.uri } }));
  await post({ _tag: "ready" });
  await post({ _tag: "mounted" });
};
const draw = () => post({ _tag: "screenViewReady" });

async function open() {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(native, { web: null, pages: 0, injected: [], focused: true });
  let world: ScreenWorld;
  const Screen = (props: { readonly route: WorldRoute }) => {
    world = useScreenWorld({ route: props.route, screen, config });
    return world.layer;
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    rs.useRealTimers();
    rs.unstubAllGlobals();
  });
  const show = (threadId: string) =>
    act(async () => root.render(<Screen route={route(threadId)} />));
  await show("a");
  return {
    show,
    turn: (event: Parameters<ScreenWorld["turn"]>[0]) => act(async () => world.turn(event)),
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
  const app = await open();
  expect(app.sees()).toEqual(list);
  await load();
  expect(app.sees()).toEqual(list);
  await draw();
  expect(app.sees()).toEqual(world);
  await app.turn("chooseList");
  expect(app.sees()).toEqual({ ...list, offered: "world" });
  await app.turn("chooseWorld");
  expect(app.sees()).toEqual(world);
});

it("leaves a list the user touched in place when the world draws", async () => {
  const app = await open();
  await load();
  await app.turn("listUsed");
  await draw();
  expect(app.sees()).toEqual({ ...list, offered: "world" });
});

it("tells the mounted page of another thread, and never mounts it again for one", async () => {
  const app = await open();
  await load();
  await draw();
  await app.show("b");
  expect(app.sees()).toEqual(world);
  expect(told()).toEqual(["mount a", "screenView b"]);
});

it("says why a world could not load, over the list, and tries again in a fresh page", async () => {
  const app = await open();
  await load();
  await act(async () => native.web!.onError());
  const problem = "Bramblewick couldn't load. Check that the plugin is running and try again.";
  expect(app.sees()).toEqual({ ...list, offered: "world", problem, page: false });
  await app.turn("retry");
  expect(app.sees()).toEqual({ ...list, pages: 2 });
  await load();
  await draw();
  expect(app.sees()).toEqual({ ...world, pages: 2 });
});

it("goes back to the list when the page's process ends, until the world has drawn again", async () => {
  const app = await open();
  await load();
  await draw();
  await act(async () => native.web!.onContentProcessDidTerminate());
  await load();
  expect(app.sees()).toEqual(list);
  await draw();
  expect(app.sees()).toEqual(world);
});

it("gives up on a page that draws nothing in time, counting only time on screen", async () => {
  rs.useFakeTimers();
  const app = await open();
  await load();
  native.focused = false;
  await app.show("a");
  await act(async () => void rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS));
  expect(app.sees()).toEqual(list);
  native.focused = true;
  await app.show("a");
  await act(async () => void rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS));
  expect(app.sees()).toMatchObject({ shown: "list", offered: "world", page: false });
  expect(app.sees().problem).not.toBeNull();
});
