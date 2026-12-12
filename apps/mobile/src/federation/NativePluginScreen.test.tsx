import { act, createElement, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  defineNativePlugin,
  useNativePage,
  type NativePageController,
} from "@t3tools/plugin-api/native";
import {
  createNativePluginRegistry,
  type NativePluginRegistry,
} from "@t3tools/plugin-api/native-registry";
import {
  nativePageRouteParams,
  type NativePageRouteParams,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";
import { expect, it, vi } from "vite-plus/test";

import {
  NativePluginPageSlot,
  resolveNativePageRoute,
  type NativePageRouteHost,
} from "./NativePluginRoute";

function routeScreen(registry: NativePluginRegistry, host: NativePageRouteHost) {
  return function RouteScreen({ route }: { route: { params: NativePageRouteParams } }) {
    const pages = useSyncExternalStore(
      registry.subscribe,
      registry.getSnapshot,
      registry.getSnapshot,
    );
    return createElement(NativePluginPageSlot, {
      route: resolveNativePageRoute(route.params, pages),
      host,
      back: () => {},
      subscribeClose: () => () => {},
      fallback: createElement("div", null, "Extension unavailable"),
      loading: createElement("div", null, "Loading"),
    });
  };
}

it("keeps a valid native release available when one route has invalid plugin parameters", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const release: NativePluginRelease = {
    format: 1,
    pluginId: "review/native-route",
    releaseId: "v1",
    hostApiVersion: "1",
    reactVersion: "19.3.0",
    reactNativeVersion: "0.88.1",
    effectVersion: "4.2.0",
    runtimeVersion: "binary",
    platforms: ["ios"],
    requiredCapabilities: [],
    pages: [
      { localId: "notes", title: "Notes", presentation: "page", locations: ["settings"] },
      { localId: "note", title: "Note", presentation: "sheet", locations: ["composer"] },
    ],
    artifact: {
      entry: "https://plugins.example/native/manifest.json",
      expose: "./native",
      container: "native_route",
    },
  };
  const identity = { react: {}, reactNative: {}, effect: {} };
  const registry = createNativePluginRegistry(
    { format: 1, plugins: [{ enabled: true, release }] },
    identity,
  );
  let disposedComposers = 0;
  const RouteScreen = routeScreen(registry, {
    registry: () => registry,
    services: () => Promise.resolve(undefined),
    createComposer: () => ({
      canInsert: false,
      insert: () => false,
      dispose() {
        disposedComposers++;
      },
      subscribe: () => () => {},
      getSnapshot: () => false,
    }),
    bindServerRead: undefined,
    openPage: () => true,
    guard: ({ children }) => children,
  });
  let notesController: NativePageController | undefined;
  registry.register(release, {
    nativePlugin: defineNativePlugin(
      release,
      [
        {
          localId: "notes",
          Component: () => {
            notesController = useNativePage();
            return createElement("div", null, "Notes page");
          },
        },
        {
          localId: "note",
          Component: () => createElement("div", null, "Note page"),
          decodeParameters(parameters) {
            if (!/^\d+$/.test(parameters.noteId ?? "")) throw new Error("Invalid note identifier");
            return parameters;
          },
        },
      ],
      identity,
    ),
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  const route = (pageId: string, parameters?: { noteId: string }) => ({
    params: nativePageRouteParams({
      pluginId: release.pluginId,
      pageId,
      environmentId: "env",
      projectId: "project",
      threadId: "thread",
      ...(parameters && { parameters }),
    }),
  });
  const render = (noteId?: string) =>
    act(() =>
      root.render(
        createElement(
          "div",
          null,
          createElement(RouteScreen, { key: "notes", route: route("notes") }),
          noteId === undefined
            ? null
            : createElement(RouteScreen, {
                key: "note",
                route: route("note", { noteId }),
              }),
        ),
      ),
    );
  let disposedAfterUnmount = 0;
  try {
    await render();
    expect(container.textContent).toBe("Notes page");
    const retained = notesController!;
    await render("invalid");
    expect(registry.getSnapshot().map(({ status }) => status)).toEqual(["available", "available"]);
    expect(registry.isActive(release.pluginId, release.releaseId)).toBe(true);
    expect(registry.serviceCatalog().loaded.has(release.pluginId)).toBe(true);
    expect(container.textContent).toBe("Notes pageExtension unavailable");
    expect(disposedComposers).toBe(1);
    expect(retained.openPage("notes")).toBe(true);
    await render("42");
    expect(container.textContent).toBe("Notes pageNote page");
    expect(disposedComposers).toBe(1);
  } finally {
    await act(() => root.unmount());
    disposedAfterUnmount = disposedComposers;
    registry.dispose();
    vi.unstubAllGlobals();
  }
  expect(disposedAfterUnmount).toBe(3);
});
