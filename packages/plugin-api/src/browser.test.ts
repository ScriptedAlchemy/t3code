import { describe, expect, it, vi } from "vite-plus/test";

import {
  createBrowserController,
  observeBrowserTarget,
  reportBrowserActions,
  scopeBrowserController,
  type BrowserActionResult,
  type BrowserSnapshot,
} from "./browser.ts";
import {
  blockedNavigationMessage,
  browserHostOriginPolicy,
  unavailableBrowserOriginPolicy,
} from "./browserHostPolicy.ts";
import type { FeaturePluginRelease } from "./featureRelease.ts";
import type { UiPlugin } from "./ui.ts";
import type { BrowserUiPluginRelease } from "./uiRelease.ts";
import { createComposerUiRegistry } from "./uiRegistry.ts";

const snapshot: BrowserSnapshot = {
  target: {
    environmentId: "environment-a",
    threadId: "thread-a",
    tabId: "tab-a",
    generation: "surface-a",
  },
  renderer: "native",
  displayUrl: "https://example.com/",
  title: "Example",
  loading: false,
  control: "human",
  canNavigate: true,
  canReload: true,
  disabledReason: null,
};
const release: BrowserUiPluginRelease = {
  format: 1,
  pluginId: "example/browser",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [
    { localId: "later", kind: "browser.toolbar", order: 20, after: ["example/browser/earlier"] },
    { localId: "earlier", kind: "browser.toolbar", order: 10 },
    { localId: "composer", kind: "toolbar", order: 0 },
  ],
  artifacts: { web: { entry: "/browser/mf-manifest.json", expose: "./ui" } },
};
const module = {
  uiPlugin: {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    target: "web",
    contributions: [
      { localId: "later", kind: "browser.toolbar", Component: () => null },
      { localId: "earlier", kind: "browser.toolbar", Component: () => null },
      { localId: "composer", kind: "toolbar", Component: () => null },
    ],
  } satisfies UiPlugin,
};

describe("browser controller ownership", () => {
  it("publishes immutable observations and stops retained actions on unmount", async () => {
    const reload = vi.fn(async () => ({ status: "dispatched" }) as const);
    const owner = createBrowserController(snapshot, { reload, navigate: reload });
    const observer = vi.fn();
    const unwatch = owner.controller.subscribe(observer);
    const initial = owner.controller.getSnapshot();
    expect(Object.isFrozen(initial)).toBe(true);
    expect(Object.isFrozen(initial.target)).toBe(true);
    owner.publish({ ...snapshot });
    expect(owner.controller.getSnapshot()).toBe(initial);
    owner.publish({ ...snapshot, title: "Updated", loading: true });
    expect(observer).toHaveBeenCalledTimes(1);
    expect(await owner.controller.actions.reload()).toEqual({ status: "dispatched" });
    expect(() =>
      owner.publish({ ...snapshot, target: { ...snapshot.target, generation: "surface-b" } }),
    ).toThrow("target lifetime");
    owner.dispose();
    expect(owner.controller.getSnapshot().canReload).toBe(false);
    expect(await owner.controller.actions.reload()).toEqual({
      status: "refused",
      reason: "inactive",
    });
    expect(reload).toHaveBeenCalledTimes(1);
    owner.resume();
    expect(owner.controller.getSnapshot().canReload).toBe(true);
    unwatch();
    owner.dispose();
  });

  it("keeps browser ordering separate and revokes unloaded, re-registered and failed instances", async () => {
    const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
    const reload = vi.fn(async () => ({ status: "dispatched" }) as const);
    const owner = createBrowserController(snapshot, { reload, navigate: reload });
    const unregister = registry.register(release, module);
    expect(registry.getSnapshot().browserToolbar.map((entry) => entry.id)).toEqual([
      "example/browser/earlier",
      "example/browser/later",
    ]);
    expect(registry.getSnapshot().toolbar.map((entry) => entry.id)).toEqual([
      "example/browser/composer",
    ]);
    const entry = registry.getSnapshot().browserToolbar[0]!;
    const retained = scopeBrowserController(owner.controller, registry, entry);
    expect(await retained.actions.reload()).toEqual({ status: "dispatched" });
    unregister();
    expect(await retained.actions.reload()).toEqual({ status: "refused", reason: "inactive" });
    expect(retained.getSnapshot().canReload).toBe(false);
    registry.register(release, module);
    const replacement = registry.getSnapshot().browserToolbar[0]!;
    expect(await retained.actions.reload()).toEqual({ status: "refused", reason: "inactive" });
    const current = scopeBrowserController(owner.controller, registry, replacement);
    expect(await current.actions.reload()).toEqual({ status: "dispatched" });
    registry.reportRenderFailure(replacement.id, new Error("fixture render failure"));
    expect(await current.actions.reload()).toEqual({ status: "refused", reason: "inactive" });
    expect(registry.getSnapshot().browserToolbar.map((item) => item.id)).toEqual([
      "example/browser/later",
    ]);
    expect(registry.getSnapshot().toolbar).toHaveLength(1);
    registry.markUnavailable(release.pluginId, new Error("artifact unavailable"));
    expect(registry.getSnapshot().browserToolbar).toEqual([]);
    expect(reload).toHaveBeenCalledTimes(2);
    registry.dispose();
    owner.dispose();
  });

  it("coalesces redacted lifecycle changes and drops queued events after revocation", async () => {
    const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
    const unregister = registry.register(release, module);
    const action = vi.fn(async () => ({ status: "dispatched" }) as const);
    const owner = createBrowserController(snapshot, { reload: action, navigate: action });
    const target = scopeBrowserController(
      owner.controller,
      registry,
      registry.getSnapshot().browserToolbar[0]!,
    );
    const listener = vi.fn();
    const stop = observeBrowserTarget(target, listener);
    owner.publish({ ...snapshot, title: "Private title", displayUrl: "https://private.example/" });
    await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();
    owner.publish({ ...snapshot, loading: true });
    owner.publish({ ...snapshot, loading: true, control: "other", canNavigate: false });
    await Promise.resolve();
    expect(listener.mock.calls).toEqual([
      [
        {
          renderer: "native",
          loading: true,
          control: "other",
          canNavigate: false,
          canReload: true,
        },
      ],
    ]);
    owner.publish(snapshot);
    unregister();
    owner.publish({ ...snapshot, title: "Later document" });
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(target.getSnapshot().title).not.toBe("Later document");
    stop();
    registry.dispose();
    owner.dispose();
  });

  it("keeps one pending delivery for a slow observer", async () => {
    const action = vi.fn(async () => ({ status: "dispatched" }) as const);
    const owner = createBrowserController(snapshot, { reload: action, navigate: action });
    const pending = Promise.withResolvers<void>();
    const listener = vi.fn(() => pending.promise);
    const stop = observeBrowserTarget(owner.controller, listener);
    owner.publish({ ...snapshot, loading: true });
    await Promise.resolve();
    owner.publish({ ...snapshot, control: "agent" });
    owner.publish({ ...snapshot, control: "other" });
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
    pending.resolve();
    await pending.promise;
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ control: "other" }));
    stop();
    owner.dispose();
  });

  it("bounds listener registrations and isolates failing observers", async () => {
    const action = vi.fn(async () => ({ status: "dispatched" }) as const);
    const owner = createBrowserController(snapshot, { reload: action, navigate: action });
    const failure = vi.fn(() => {
      throw new Error("observer failed");
    });
    const observe = (listener: () => void) => observeBrowserTarget(owner.controller, listener);
    const stopFailed = observe(failure);
    const healthy = vi.fn();
    const stops = Array.from({ length: 7 }, () => observe(healthy));
    expect(() => observe(healthy)).toThrow(RangeError);
    owner.publish({ ...snapshot, loading: true });
    await Promise.resolve();
    expect(healthy).toHaveBeenCalledTimes(7);
    const last = observe(healthy);
    owner.publish(snapshot);
    await Promise.resolve();
    expect(failure).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(15);
    last();
    stopFailed();
    stops.forEach((stop) => stop());
    owner.dispose();
  });

  it("keeps menu and panel registrations scoped and isolates a failed panel", async () => {
    const surfaces: BrowserUiPluginRelease = {
      ...release,
      contributions: [
        { localId: "menu", kind: "browser.menu", order: 1 },
        { localId: "panel", kind: "browser.panel", order: 1 },
      ],
    };
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: true, release: surfaces }],
    });
    const dispose = registry.register(surfaces, {
      uiPlugin: {
        ...module.uiPlugin,
        contributions: [
          { localId: "menu", kind: "browser.menu", Component: () => null },
          { localId: "panel", kind: "browser.panel", Component: () => null },
        ],
      },
    });
    const { browserMenu, browserPanels, browserToolbar } = registry.getSnapshot();
    expect(browserToolbar).toEqual([]);
    expect(browserMenu.map((item) => item.id)).toEqual(["example/browser/menu"]);
    expect(browserPanels.map((item) => item.id)).toEqual(["example/browser/panel"]);
    const run = vi.fn(async () => ({ status: "dispatched" }) as const);
    const owner = createBrowserController(snapshot, { navigate: run, reload: run });
    const menu = scopeBrowserController(owner.controller, registry, browserMenu[0]!);
    const panel = scopeBrowserController(owner.controller, registry, browserPanels[0]!);
    registry.reportRenderFailure(browserPanels[0]!.id, new Error("Panel unavailable"));
    expect(await panel.actions.reload()).toEqual({ status: "refused", reason: "inactive" });
    expect(await menu.actions.reload()).toEqual({ status: "dispatched" });
    dispose();
    expect(await menu.actions.reload()).toEqual({ status: "refused", reason: "inactive" });
    registry.dispose();
    owner.dispose();
  });

  it("uses exact selected origins for preview navigation even before a remote loads", () => {
    const policy: BrowserUiPluginRelease = {
      ...release,
      contributions: [
        {
          localId: "gate",
          kind: "browser.navigation.deny",
          order: 0,
          origins: ["https://blocked.example"],
        },
      ],
    };
    const select = (enabled: boolean, item = policy) =>
      createComposerUiRegistry({ format: 1, plugins: [{ enabled, release: item }] });
    const registry = select(true);
    expect(
      registry.deniesPreviewNavigation("https://BLOCKED.example:443/private?token=redacted"),
    ).toBe(true);
    for (const url of [
      "http://blocked.example/",
      "https://blocked.example:444/",
      "https://blocked.example.other/",
    ]) {
      expect(registry.deniesPreviewNavigation(url)).toBe(false);
    }
    registry.markUnavailable(policy.pluginId, new Error("remote unavailable"));
    expect(registry.deniesPreviewNavigation("https://blocked.example/")).toBe(true);
    const disabled = select(false);
    expect(disabled.deniesPreviewNavigation("https://blocked.example/")).toBe(false);
    expect(() =>
      select(true, {
        ...policy,
        contributions: [
          {
            localId: "bad",
            kind: "browser.navigation.deny",
            order: 0,
            origins: ["https://blocked.example/a"],
          },
        ],
      }),
    ).toThrow("canonical");
    registry.dispose();
    disabled.dispose();
  });

  it("does not activate disabled browser plugins and rejects cross-surface ordering", () => {
    const disabled = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: false, release }],
    });
    expect(disabled.getSnapshot().browserToolbar).toEqual([]);
    expect(() => disabled.register(release, module)).toThrow(Error);
    expect(disabled.getSnapshot().browserToolbar).toEqual([]);
    disabled.dispose();
    expect(() =>
      createComposerUiRegistry({
        format: 1,
        plugins: [
          {
            enabled: true,
            release: {
              ...release,
              contributions: [
                {
                  localId: "browser",
                  kind: "browser.toolbar",
                  order: 0,
                  after: ["example/browser/composer"],
                },
                { localId: "composer", kind: "toolbar", order: 0 },
              ],
            },
          },
        ],
      }),
    ).toThrow(Error);
  });
});

describe("host-owned browser action results", () => {
  it("reports every action result to the host, whatever the plugin does with it", async () => {
    const results: Array<{ result: BrowserActionResult; contributionId: string }> = [];
    const navigate = vi.fn(async () => ({ status: "dispatched" }) as const);
    const reload = vi.fn(async () => ({ status: "refused", reason: "not-controlling" }) as const);
    const actions = reportBrowserActions(
      { navigate, reload },
      (result, contributionId) => results.push({ result, contributionId }),
      "example/browser/navigate",
    );
    expect(await actions.navigate("https://example.com/")).toEqual({ status: "dispatched" });
    expect(await actions.reload()).toEqual({ status: "refused", reason: "not-controlling" });
    // The plugin keeps the exact result; the host learns the same thing.
    expect(results).toEqual([
      { result: { status: "dispatched" }, contributionId: "example/browser/navigate" },
      {
        result: { status: "refused", reason: "not-controlling" },
        contributionId: "example/browser/navigate",
      },
    ]);
  });

  it("reports a plugin action that throws as a failure instead of losing it", async () => {
    const results: Array<BrowserActionResult> = [];
    const actions = reportBrowserActions(
      {
        navigate: async () => {
          throw new Error("plugin crashed");
        },
        reload: async () => ({ status: "dispatched" }) as const,
      },
      (result) => results.push(result),
      "example/browser/navigate",
    );
    await expect(actions.navigate("https://example.com/")).rejects.toThrow("plugin crashed");
    expect(results).toEqual([{ status: "failed" }]);
  });
});

describe("execution host origin rules", () => {
  const feature = {
    format: 29,
    pluginId: "example/policy",
    releaseId: "v1",
    hostApiVersion: "1",
    effectVersion: "4.1.6",
    reactVersion: "19.3.0",
    operations: [{ localId: "summary", version: "1", scope: "thread", access: "read" }],
    contributions: [
      {
        localId: "deny",
        kind: "browser.navigation.deny",
        order: 0,
        origins: ["https://blocked.example"],
      },
    ],
    artifacts: {
      node: { entry: "https://plugins.example/node/mf-manifest.json", expose: "./feature" },
      web: { entry: "/federation/policy/mf-manifest.json", expose: "./ui" },
    },
  } satisfies FeaturePluginRelease;
  const select = (enabled: boolean) => ({
    format: 1 as const,
    plugins: [{ enabled, release: feature }],
  });

  const installed = (enabled: boolean, unavailable: ReadonlyArray<string> = []) => ({
    selection: select(enabled),
    unavailable: unavailable.map((pluginId) => ({ pluginId })),
  });

  it("reads the configured selection in place of the installed one", () => {
    const configured = browserHostOriginPolicy(JSON.stringify(select(true)), installed(false));
    expect(configured.denies("https://blocked.example/private")).toBe(true);
    expect(configured.denies("https://allowed.example/")).toBe(false);
    expect(browserHostOriginPolicy(undefined, installed(true)).active).toBe(true);
    expect(browserHostOriginPolicy(undefined, installed(false)).active).toBe(false);
    expect(browserHostOriginPolicy(undefined, undefined).denies("https://blocked.example/")).toBe(
      false,
    );
  });

  it("keeps the rules of a selected release whose artifacts failed verification", () => {
    const policy = browserHostOriginPolicy(undefined, installed(false, ["example/policy"]));
    expect(policy.denies("https://blocked.example/")).toBe(true);
  });

  it("refuses every reachable address when the selection cannot be read", () => {
    expect(unavailableBrowserOriginPolicy.denies("https://allowed.example/")).toBe(true);
    expect(unavailableBrowserOriginPolicy.denies("about:blank")).toBe(false);
    expect(blockedNavigationMessage(unavailableBrowserOriginPolicy)).toContain(
      "feature selection could not be read",
    );
  });
});
