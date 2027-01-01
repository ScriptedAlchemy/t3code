/* oxlint-disable t3code/no-mock-soup-in-tests -- The route screen imports native views and the app's connection state. The plugin runtime, services and page session under it are real. */
import { defineNativePlugin, useNativePage } from "@t3tools/plugin-api/native";
import type { NativePageController } from "@t3tools/plugin-api/native";
import {
  NATIVE_PLUGIN_CAPABILITIES,
  nativePageRouteParams,
  type NativePageRouteParams,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";
import {
  defineFeatureService,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { act, createContext, use, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, rs } from "@rstest/core";

import type { initializeNativePluginRuntime as InitializeRuntime } from "./nativeLoader";

const host = rs.hoisted(() => ({
  runtime: null as ReturnType<typeof InitializeRuntime> | null,
  disposedComposers: 0,
}));
rs.mock("@react-navigation/native", () => {
  const Context = createContext<unknown>(undefined);
  return {
    NavigationContext: Context,
    StackActions: { replace: () => ({}) },
    useNavigation: () => use(Context),
    useRoute: () => ({ name: "NativePluginPage", key: (use(Context) as { key: string }).key }),
  };
});
rs.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
rs.mock("../components/RenderErrorBoundary", () => ({
  RenderErrorBoundary: ({ children }: { children?: ReactNode }) => children,
}));
rs.mock("../components/ui/AppBar", () => ({ AppBar: () => null }));
rs.mock("../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => "Loading" }));
rs.mock("../components/ui/EmptyState", () => ({
  EmptyState: ({ title }: { title: string }) => <p>{title}</p>,
}));
rs.mock("../components/ui/useBarInset", () => ({ useBarOverlap: () => 0 }));
rs.mock("./navigation", () => ({ openNativePage: () => true }));
// The WebView under the runtime page has no DOM build; the fallback choice is what is tested here.
rs.mock("./RuntimeNavigationPage", () => ({
  RuntimeNavigationPage: ({ target }: { target: { pluginId: string; pageId: string } }) => (
    <p>{`runtime ${target.pluginId}/${target.pageId}`}</p>
  ),
}));
rs.mock("./serverReads", () => ({ bindNativeServerRead: () => undefined }));
rs.mock("./composerTokens", () => ({
  createNativeComposerTokenInserter: () => ({
    canInsert: false,
    insert: () => false,
    dispose: () => host.disposedComposers++,
    subscribe: () => () => {},
    getSnapshot: () => false,
  }),
}));
rs.mock("./nativePlugins", () => ({
  currentNativePluginRegistry: () => host.runtime!.registry,
  currentNativePluginServices: () => host.runtime!.services(),
  useNativePluginPages: () => {
    const { subscribe, getSnapshot } = host.runtime!.registry;
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  },
}));

import { NavigationContext } from "@react-navigation/native";

import { initializeNativePluginRuntime } from "./nativeLoader";
import { NativePluginRouteScreen } from "./NativePluginScreen";

const echo = defineFeatureService({
  id: "example/echo",
  version: "1",
  scope: "thread",
  target: "native",
  input: Schema.String,
  output: Schema.String,
  error: Schema.Never,
});
const { id, version, scope, target } = echo;
const token = { id, version, scope, target };
const shared = {
  format: 2,
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.88.1",
  effectVersion: "4.1.6",
  runtimeVersion: "binary-v1",
  platforms: ["ios"],
  requiredCapabilities: [],
} as const;
const artifact = {
  entry: "https://plugins.example/native/mf-manifest.json",
  expose: "./native",
} as const;
const provider: NativePluginRelease = {
  ...shared,
  pluginId: "example/provider",
  pages: [],
  providedServices: [{ localId: "echo", token }],
  artifact: { ...artifact, container: "native_provider" },
};
const consumer: NativePluginRelease = {
  ...shared,
  pluginId: "example/consumer",
  pages: [
    { localId: "sibling", title: "Sibling", presentation: "page", locations: ["settings"] },
    { localId: "closing", title: "Closing", presentation: "page", locations: ["settings"] },
    { localId: "note", title: "Note", presentation: "sheet", locations: ["composer"] },
  ],
  requiredServices: [{ localId: "echo", token, providers: [provider.pluginId] }],
  artifact: { ...artifact, container: "native_consumer" },
};
const routeTo = (pageId: string, parameters?: Record<string, string>) =>
  nativePageRouteParams({
    pluginId: consumer.pluginId,
    pageId,
    environmentId: "env",
    projectId: "project",
    threadId: "thread",
    ...(parameters && { parameters }),
  });

/** The provider holds this call's reply until the test releases it. */
const HELD = "held";

async function mount() {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const events: string[] = [];
  const reply = Promise.withResolvers<void>();
  const controllers = new Map<string, NativePageController>();
  const implementation = implementFeatureService({
    localId: "echo",
    definition: echo,
    acquire: Effect.gen(function* () {
      events.push("start");
      yield* Effect.addFinalizer(() => Effect.sync(() => events.push("stop")));
      return (value: string) =>
        Effect.gen(function* () {
          if (value === HELD) {
            events.push("held");
            yield* Effect.promise(() => reply.promise).pipe(
              Effect.onInterrupt(() => Effect.sync(() => events.push("interrupted"))),
            );
          }
          return value;
        });
    }),
  });
  const identity = { react: {}, reactNative: {}, effect: {} };
  const runtime = initializeNativePluginRuntime(
    { format: 1, plugins: [consumer, provider].map((release) => ({ enabled: true, release })) },
    { ...shared, platform: "ios", capabilities: NATIVE_PLUGIN_CAPABILITIES },
    identity,
    async (release) => ({
      nativePlugin: defineNativePlugin(
        release,
        release.pages.map(({ localId }) => ({
          localId,
          Component: () => {
            controllers.set(localId, useNativePage());
            return <p>{localId}</p>;
          },
          decodeParameters: (parameters) => {
            if (parameters.noteId === "invalid") throw new Error("Invalid note identifier");
            return parameters;
          },
        })),
        identity,
        release.providedServices ? [implementation] : [],
      ),
    }),
  );
  await runtime.ready;
  host.runtime = runtime;
  host.disposedComposers = 0;

  const container = document.createElement("div");
  const root = createRoot(container);
  const removed = new Set<string>();
  const closing = new Map<string, Set<(event: { defaultPrevented: boolean }) => void>>();
  const navigationFor = (key: string) => ({
    key,
    getState: () => ({ routes: removed.has(key) ? [] : [{ key }] }),
    canGoBack: () => true,
    goBack: () => {},
    dispatch: () => {},
    addListener: (event: string, listener: (event: { defaultPrevented: boolean }) => void) => {
      if (event !== "beforeRemove") return () => {};
      const listeners = closing.get(key) ?? new Set<typeof listener>();
      closing.set(key, listeners.add(listener));
      return () => listeners.delete(listener);
    },
  });
  const show = (routes: Readonly<Record<string, NativePageRouteParams>>) =>
    act(() =>
      root.render(
        Object.entries(routes).map(([key, params]) => (
          <NavigationContext key={key} value={navigationFor(key) as never}>
            <NativePluginRouteScreen route={{ params } as never} />
          </NavigationContext>
        )),
      ),
    );
  onTestFinished(async () => {
    await act(() => root.unmount());
    runtime.dispose();
    host.runtime = null;
    rs.unstubAllGlobals();
  });
  return {
    events,
    reply,
    show,
    text: () => [...container.querySelectorAll("p")].map(({ textContent }) => textContent),
    call: (pageId: string, value: string) => controllers.get(pageId)!.service("echo", echo, value),
    controllers,
    beforeRemove: (key: string, prevented = false) => {
      const event = { defaultPrevented: false };
      for (const listener of closing.get(key) ?? []) listener(event);
      if (prevented) event.defaultPrevented = true;
      else removed.add(key);
    },
  };
}

it("draws a page no native plugin answers in the runtime, and only with an environment", async () => {
  const { show, text } = await mount();
  await show({
    native: routeTo("sibling"),
    web: { pluginId: "tracedecay/workspace", pageId: "squad", environmentId: "env" },
    unscoped: { pluginId: "tracedecay/workspace", pageId: "squad" },
  });
  expect(text()).toEqual([
    "sibling",
    "runtime tracedecay/workspace/squad",
    "Extension unavailable",
  ]);
});

it("keeps the original page usable when a later listener prevents removal", async () => {
  const { show, controllers, beforeRemove, call } = await mount();
  await show({ closing: routeTo("closing") });
  const controller = controllers.get("closing")!;
  beforeRemove("closing", true);
  expect(controller.openPage("sibling")).toBe(false);
  await Promise.resolve();
  expect(controller.openPage("sibling")).toBe(true);
  expect(await call("closing", "again")).toEqual({ ok: true, value: "again" });
});

it.each(["beforeRemove", "unmount"] as const)(
  "cancels only the closing page's pending service call on %s",
  async (ending) => {
    const { events, reply, show, text, call, beforeRemove } = await mount();
    const sibling = routeTo("sibling");
    await show({ sibling, closing: routeTo("closing") });
    const kept = call("sibling", HELD);
    const cancelled = call("closing", HELD);
    await rs.waitFor(() => expect(events).toEqual(["start", "held", "held"]));

    if (ending === "beforeRemove") beforeRemove("closing");
    else await show({ sibling });
    await rs.waitFor(() => expect(events).toEqual(["start", "held", "held", "interrupted"]));
    expect(await cancelled).toEqual({ ok: false, code: "cancelled", retryable: false });
    // The route starts closing while its screen is still on display.
    expect(text()).toEqual(ending === "beforeRemove" ? ["sibling", "closing"] : ["sibling"]);
    expect(await call("closing", "late")).toMatchObject({ code: "cancelled" });

    reply.resolve();
    expect(await kept).toEqual({ ok: true, value: HELD });
    expect(await call("sibling", "again")).toEqual({ ok: true, value: "again" });
    await show({});
    await rs.waitFor(() => expect(events.at(-1)).toBe("stop"));
    expect(events.filter((event) => event === "start" || event === "stop")).toHaveLength(2);
  },
);

it("keeps a sibling page's service alive when another route has invalid parameters", async () => {
  const { events, reply, show, text, call } = await mount();
  const sibling = routeTo("sibling");
  await show({ sibling });
  const pending = call("sibling", HELD);
  await rs.waitFor(() => expect(events).toEqual(["start", "held"]));

  await show({
    sibling,
    rejected: routeTo("note", { noteId: "invalid" }),
    undecodable: { ...routeTo("note"), pluginId: "" },
  });
  expect(text()).toEqual(["sibling", "Extension unavailable", "Extension unavailable"]);
  expect(host.disposedComposers).toBe(1);
  reply.resolve();
  expect(await pending).toEqual({ ok: true, value: HELD });

  await show({ sibling, valid: routeTo("note", { noteId: "42" }) });
  expect(text()).toEqual(["sibling", "note"]);
  expect(await call("note", "hi")).toEqual({ ok: true, value: "hi" });
  expect(await call("sibling", "hi")).toEqual({ ok: true, value: "hi" });
  expect(events).toEqual(["start", "held"]);
});
