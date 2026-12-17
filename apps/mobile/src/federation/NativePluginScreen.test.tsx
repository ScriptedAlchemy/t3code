import { act, createElement, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  defineNativePlugin,
  useNativePage,
  type NativePageController,
} from "@t3tools/plugin-api/native";
import { createNativePluginRegistry } from "@t3tools/plugin-api/native-registry";
import {
  nativePageRouteParams,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  registry: null as ReturnType<typeof createNativePluginRegistry> | null,
  disposedComposers: 0,
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack() {} }) }));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../components/RenderErrorBoundary", () => ({
  RenderErrorBoundary: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => createElement("div", null, "Loading"),
}));
vi.mock("../components/ui/EmptyState", () => ({
  EmptyState: ({ title }: { title: string }) => createElement("div", null, title),
}));
vi.mock("../components/ui/SheetHeader", () => ({ SheetCloseButton: () => null }));
vi.mock("../components/ui/useBarInset", () => ({ useBarOverlap: () => 0 }));
vi.mock("./navigation", () => ({ openNativePage: () => true }));
vi.mock("./serverReads", () => ({ bindNativeServerRead: () => undefined }));
vi.mock("./composerTokens", () => ({
  createNativeComposerTokenInserter: () => ({
    canInsert: false,
    insert: () => false,
    dispose() {
      state.disposedComposers++;
    },
    subscribe: () => () => {},
    getSnapshot: () => false,
  }),
}));
vi.mock("./nativePlugins", () => ({
  currentNativePluginRegistry: () => state.registry!,
  currentNativePluginServices: () => Promise.resolve(undefined),
  useNativePluginPages: () =>
    useSyncExternalStore(
      state.registry!.subscribe,
      state.registry!.getSnapshot,
      state.registry!.getSnapshot,
    ),
}));
import { NativePluginRouteScreen } from "./NativePluginScreen";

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
  state.registry = registry;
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
          createElement(NativePluginRouteScreen, { key: "notes", route: route("notes") }),
          noteId === undefined
            ? null
            : createElement(NativePluginRouteScreen, {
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
    expect(state.disposedComposers).toBe(1);
    expect(retained.openPage("notes")).toBe(true);
    await render("42");
    expect(container.textContent).toBe("Notes pageNote page");
    expect(state.disposedComposers).toBe(1);
  } finally {
    await act(() => root.unmount());
    disposedAfterUnmount = state.disposedComposers;
    registry.dispose();
    state.registry = null;
    state.disposedComposers = 0;
    vi.unstubAllGlobals();
  }
  expect(disposedAfterUnmount).toBe(3);
});
