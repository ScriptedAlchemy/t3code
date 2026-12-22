import { describe, expect, it, vi } from "vite-plus/test";

import {
  createBrowserController,
  observeBrowserTarget,
  reportBrowserActions,
  scopeBrowserController,
  type BrowserActionResult,
  type BrowserActions,
  type BrowserController,
  type BrowserSnapshot,
  type BrowserTargetObservation,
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
  it("publishes immutable observations across disposal and resumption", async () => {
    const reload = vi.fn(async () => ({ status: "dispatched" }) as const);
    const owner = createBrowserController(snapshot, { reload, navigate: reload });
    const observed: BrowserSnapshot[] = [];
    const unwatch = owner.controller.subscribe(() => observed.push(owner.controller.getSnapshot()));
    const initial = owner.controller.getSnapshot();
    expect(Object.isFrozen(initial)).toBe(true);
    expect(Object.isFrozen(initial.target)).toBe(true);
    owner.publish({ ...snapshot });
    expect(owner.controller.getSnapshot()).toBe(initial);
    owner.publish({ ...snapshot, title: "Updated", loading: true });
    expect(observed).toHaveLength(1);
    expect(await owner.controller.actions.reload()).toEqual({ status: "dispatched" });
    expect(() =>
      owner.publish({ ...snapshot, target: { ...snapshot.target, generation: "surface-b" } }),
    ).toThrow("target lifetime");
    owner.dispose();
    expect(observed).toHaveLength(2);
    expect(observed[1]).toMatchObject({ canReload: false, disabledReason: "inactive" });
    expect(await owner.controller.actions.reload()).toEqual({
      status: "refused",
      reason: "inactive",
    });
    expect(reload).toHaveBeenCalledTimes(1);
    owner.resume();
    expect(observed).toHaveLength(3);
    expect(observed[2]).toEqual(observed[0]);
    unwatch();
    owner.dispose();
    expect(observed).toHaveLength(3);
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
    owner.dispose();
    owner.resume();
    owner.publish({ ...snapshot, loading: true });
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
    const stopAfterResume = observeBrowserTarget(target, listener);
    owner.publish(snapshot);
    unregister();
    owner.publish({ ...snapshot, title: "Later document" });
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(target.getSnapshot().title).not.toBe("Later document");
    stop();
    stopAfterResume();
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

  it("keeps one delivery outstanding when the target changes while an observer runs", async () => {
    // Enough microtask turns for any queued or chained delivery to run.
    const drain = async () => {
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    };
    const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
    const unregister = registry.register(release, module);
    // The host hands control to another viewer before its reload settles.
    const reload = vi.fn(async () => {
      owner.publish({ ...snapshot, control: "other" });
      return { status: "dispatched" } as const;
    });
    const owner = createBrowserController(snapshot, { reload, navigate: reload });
    const target = scopeBrowserController(
      owner.controller,
      registry,
      registry.getSnapshot().browserToolbar[0]!,
    );
    const gates: Array<PromiseWithResolvers<void>> = [];
    const listener = vi.fn((_event: BrowserTargetObservation) => {
      if (gates.length === 0) void target.actions.reload();
      gates.push(Promise.withResolvers<void>());
      return gates.at(-1)!.promise;
    });
    const stop = observeBrowserTarget(target, listener);
    owner.publish({ ...snapshot, control: "agent" });
    await drain();
    expect(reload).toHaveBeenCalledTimes(1);
    owner.publish({ ...snapshot, control: "other", loading: true });
    await drain();
    expect(listener.mock.calls).toEqual([[expect.objectContaining({ control: "agent" })]]);
    gates[0]!.resolve();
    await drain();
    expect(listener.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ control: "agent" }),
      expect.objectContaining({ control: "other", loading: true }),
    ]);

    owner.publish({ ...snapshot, control: "none" });
    unregister();
    gates[1]!.resolve();
    await drain();
    expect(listener).toHaveBeenCalledTimes(2);
    stop();

    const sync = vi.fn();
    const stopSync = observeBrowserTarget(owner.controller, sync);
    owner.publish({ ...snapshot, control: "agent" });
    await drain();
    owner.publish(snapshot);
    await drain();
    expect(sync.mock.calls.map(([event]) => event.control)).toEqual(["agent", "human"]);
    stopSync();

    const rejected = Promise.withResolvers<void>();
    const failing = vi.fn(() => rejected.promise);
    observeBrowserTarget(owner.controller, failing);
    owner.publish({ ...snapshot, loading: true });
    await drain();
    owner.publish(snapshot);
    rejected.reject(new Error("observer failed"));
    await drain();
    owner.publish({ ...snapshot, control: "other" });
    await drain();
    expect(failing).toHaveBeenCalledTimes(1);
    registry.dispose();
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
  const unscoped = (actions: BrowserActions): BrowserController => ({
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    actions,
  });

  it("reports every action result to the host, whatever the plugin does with it", async () => {
    const results: Array<{ result: BrowserActionResult; contributionId: string }> = [];
    const navigate = vi.fn(async () => ({ status: "dispatched" }) as const);
    const reload = vi.fn(async () => ({ status: "refused", reason: "not-controlling" }) as const);
    const actions = reportBrowserActions(
      unscoped({ navigate, reload }),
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
      unscoped({
        navigate: async () => {
          throw new Error("plugin crashed");
        },
        reload: async () => ({ status: "dispatched" }) as const,
      }),
      (result) => results.push(result),
      "example/browser/navigate",
    );
    await expect(actions.navigate("https://example.com/")).rejects.toThrow("plugin crashed");
    expect(results).toEqual([{ status: "failed" }]);
  });

  it("reports only results that still describe the contribution's preview", async () => {
    const dispatched = { status: "dispatched" } as const;
    const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
    let unregister = registry.register(release, module);
    let gate = Promise.withResolvers<void>();
    const run = vi.fn(async () => {
      await gate.promise;
      return dispatched;
    });
    const idle: BrowserSnapshot = { ...snapshot, control: "none" };
    const owner = createBrowserController(idle, { navigate: run, reload: run });
    const reported: BrowserActionResult[] = [];
    const scoped = () => {
      const entry = registry.getSnapshot().browserToolbar[0]!;
      const controller = scopeBrowserController(owner.controller, registry, entry);
      return reportBrowserActions(controller, (result) => reported.push(result), entry.id);
    };
    const finish = async (pending: Promise<BrowserActionResult>, change = () => {}) => {
      change();
      gate.resolve();
      gate = Promise.withResolvers<void>();
      return pending;
    };
    let actions = scoped();
    // Taking control and starting to load are what the action itself does.
    const takeover = () => owner.publish({ ...idle, control: "human", loading: true });
    expect(await finish(actions.reload(), takeover)).toEqual(dispatched);
    expect(reported).toEqual([dispatched]);

    const otherViewer = () => owner.publish({ ...snapshot, control: "other" });
    expect(await finish(actions.reload(), otherViewer)).toEqual(dispatched);
    owner.publish(snapshot);
    const handedBack = () => {
      otherViewer();
      owner.publish(snapshot);
    };
    expect(await finish(actions.reload(), handedBack)).toEqual(dispatched);
    const revoked = () =>
      owner.publish({
        ...snapshot,
        canNavigate: false,
        canReload: false,
        disabledReason: "permission-denied",
      });
    expect(await finish(actions.navigate("https://example.com/"), revoked)).toEqual(dispatched);
    owner.publish(snapshot);
    expect(reported).toHaveLength(1);

    const retained = actions;
    const replace = () => {
      unregister();
      unregister = registry.register(release, module);
    };
    expect(await finish(retained.reload(), replace)).toEqual(dispatched);
    expect(await retained.reload()).toEqual({ status: "refused", reason: "inactive" });
    expect(reported).toHaveLength(1);
    actions = scoped();
    expect(await finish(actions.reload())).toEqual(dispatched);
    expect(reported).toEqual([dispatched, dispatched]);

    const reinstalled = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: true, release }],
    });
    const reinstall = () => {
      registry.dispose();
      reinstalled.register(release, module);
    };
    expect(await finish(actions.reload(), reinstall)).toEqual(dispatched);
    expect(reported).toHaveLength(2);

    const next = scopeBrowserController(
      owner.controller,
      reinstalled,
      reinstalled.getSnapshot().browserToolbar[0]!,
    );
    actions = reportBrowserActions(next, (result) => reported.push(result), "example/browser");
    expect(await finish(actions.reload(), owner.dispose)).toEqual(dispatched);
    expect(reported).toHaveLength(2);
    expect(run).toHaveBeenCalledTimes(8);
    reinstalled.dispose();
  });

  it.each(["canNavigate", "canReload"] as const)(
    "drops pending host feedback when %s changes and then recovers",
    async (availability) => {
      const gate = Promise.withResolvers<BrowserActionResult>();
      const failure = { status: "failed" } as const;
      const owner = createBrowserController(snapshot, {
        navigate: () => gate.promise,
        reload: async () => failure,
      });
      const reported = vi.fn();
      const actions = reportBrowserActions(owner.controller, reported, "example/browser/navigate");
      const pending = actions.navigate(snapshot.displayUrl);

      owner.publish({ ...snapshot, [availability]: false });
      owner.publish(snapshot);

      gate.resolve(failure);
      await expect(pending).resolves.toEqual(failure);
      expect(reported).not.toHaveBeenCalled();
      await expect(actions.reload()).resolves.toEqual(failure);
      expect(reported).toHaveBeenCalledExactlyOnceWith(failure, "example/browser/navigate");
    },
  );

  it.each([
    { agentReturns: false, hostReceives: true },
    { agentReturns: true, hostReceives: false },
  ])(
    "keeps feedback across the viewer's takeover only while the agent stays away (agent returns: $agentReturns)",
    async ({ agentReturns, hostReceives }) => {
      const gate = Promise.withResolvers<BrowserActionResult>();
      const dispatched = { status: "dispatched" } as const;
      const agent = { ...snapshot, control: "agent" } as const;
      const owner = createBrowserController(agent, {
        navigate: () => gate.promise,
        reload: () => gate.promise,
      });
      const reported = vi.fn();
      const actions = reportBrowserActions(owner.controller, reported, "example/browser/navigate");
      const pending = actions.navigate(snapshot.displayUrl);

      owner.publish({ ...agent, control: "human", loading: true });
      if (agentReturns) owner.publish(agent);

      gate.resolve(dispatched);
      await expect(pending).resolves.toEqual(dispatched);
      expect(reported.mock.calls).toEqual(
        hostReceives ? [[dispatched, "example/browser/navigate"]] : [],
      );
    },
  );

  it.each([
    { startLoading: false, loadingUpdates: [true] },
    { startLoading: true, loadingUpdates: [false] },
    { startLoading: false, loadingUpdates: [true, false] },
  ])(
    "drops a pending streamed control refusal across loading updates $loadingUpdates",
    async ({ startLoading, loadingUpdates }) => {
      const gate = Promise.withResolvers<BrowserActionResult>();
      const refused = { status: "refused", reason: "not-controlling" } as const;
      const stream = {
        ...snapshot,
        renderer: "streamed",
        control: "agent",
        loading: startLoading,
      } as const;
      const owner = createBrowserController(stream, {
        navigate: () => gate.promise,
        reload: () => gate.promise,
      });
      const reported = vi.fn();
      const actions = reportBrowserActions(owner.controller, reported, "example/browser/navigate");
      const pending = actions.navigate("https://example.com/requested");

      for (const loading of loadingUpdates) owner.publish({ ...stream, loading });

      gate.resolve(refused);
      await expect(pending).resolves.toEqual(refused);
      expect(reported).not.toHaveBeenCalled();
      await expect(actions.reload()).resolves.toEqual(refused);
      expect(reported).toHaveBeenCalledExactlyOnceWith(refused, "example/browser/navigate");
    },
  );

  it.each([
    { initiallyLoaded: false, observedUrl: "https://example.com/", hostReceives: true },
    { initiallyLoaded: true, observedUrl: "https://example.com/", hostReceives: true },
    { initiallyLoaded: true, observedUrl: "https://example.com/other", hostReceives: false },
  ])(
    "reports a native navigation according to the address that starts loading ($initiallyLoaded, $observedUrl)",
    async ({ initiallyLoaded, observedUrl, hostReceives }) => {
      const gate = Promise.withResolvers<BrowserActionResult>();
      const dispatched = { status: "dispatched" } as const;
      const current = {
        ...snapshot,
        displayUrl: initiallyLoaded ? "https://example.com/previous" : "",
        canReload: initiallyLoaded,
      };
      const owner = createBrowserController(current, {
        navigate: () => gate.promise,
        reload: () => gate.promise,
      });
      const reported = vi.fn();
      const actions = reportBrowserActions(owner.controller, reported, "example/browser/navigate");
      const pending = actions.navigate("https://EXAMPLE.COM:443");

      owner.publish({ ...current, displayUrl: observedUrl, loading: true, canReload: true });

      gate.resolve(dispatched);
      await expect(pending).resolves.toEqual(dispatched);
      expect(reported.mock.calls).toEqual(
        hostReceives ? [[dispatched, "example/browser/navigate"]] : [],
      );
    },
  );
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
    expect(configured.denies("https://BLOCKED.example:443/private?token=redacted")).toBe(true);
    for (const url of [
      "http://blocked.example/",
      "https://blocked.example:444/",
      "https://blocked.example.other/",
    ]) {
      expect(configured.denies(url)).toBe(false);
    }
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

  it("requires canonical origins in the host selection", () => {
    const invalid = JSON.stringify(select(true)).replace(
      '"https://blocked.example"',
      '"https://blocked.example/a"',
    );
    expect(() => browserHostOriginPolicy(invalid, undefined)).toThrow("canonical");
  });

  it("refuses every reachable address when the selection cannot be read", () => {
    expect(unavailableBrowserOriginPolicy.denies("https://allowed.example/")).toBe(true);
    expect(unavailableBrowserOriginPolicy.denies("about:blank")).toBe(false);
    expect(blockedNavigationMessage(unavailableBrowserOriginPolicy)).toContain(
      "feature selection could not be read",
    );
  });
});
