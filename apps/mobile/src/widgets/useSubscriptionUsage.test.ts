import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, rs } from "@rstest/core";

const fixture = rs.hoisted(() => ({
  appState: "active",
  appStateListeners: new Set<() => void>(),
  widgetInstalled: true,
  widgetListeners: new Set<() => void>(),
  refreshed: [] as string[],
}));

rs.mock("./subscriptionUsageWidgetPresence", () => ({
  subscriptionUsageWidgetPresence: {
    getSnapshot: () => fixture.widgetInstalled,
    subscribe: (listener: () => void) => {
      fixture.widgetListeners.add(listener);
      return () => fixture.widgetListeners.delete(listener);
    },
    refresh: () => Promise.resolve(fixture.widgetInstalled),
  },
}));

rs.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return fixture.appState;
    },
    addEventListener: (_event: string, listener: () => void) => {
      fixture.appStateListeners.add(listener);
      return { remove: () => fixture.appStateListeners.delete(listener) };
    },
  },
  AccessibilityInfo: { addEventListener: rs.fn(), isReduceMotionEnabled: rs.fn() },
}));

rs.mock("../state/atom-registry", () => {
  const { AtomRegistry } = effectReactivity;
  return { appAtomRegistry: AtomRegistry.make() };
});

rs.mock("../connection/catalog", () => {
  const { Atom } = effectReactivity;
  return { environmentCatalog: { catalogValueAtom: Atom.make({ isReady: false }) } };
});

rs.mock("../state/launch-fresh", () => {
  const { Atom } = effectReactivity;
  return { launchFreshAtom: Atom.make(false).pipe(Atom.keepAlive) };
});

rs.mock("../state/presentation", () => {
  const { Atom } = effectReactivity;
  return {
    environmentPresentations: { presentationsAtom: Atom.make(new Map<string, unknown>()) },
  };
});

rs.mock("../state/shell", () => {
  const { Atom } = effectReactivity;
  const Option = effectOption;
  return {
    environmentShell: {
      stateValueAtom: Atom.family((_id: string) =>
        Atom.make({ status: "synchronizing", error: Option.none<string>() }),
      ),
    },
  };
});

rs.mock("../state/server", () => ({
  serverEnvironment: { refreshProviders: { label: "Refresh providers" } },
}));

rs.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: (
    _registry: unknown,
    _command: unknown,
    input: { readonly environmentId: string; readonly input?: { readonly limitsOnly?: boolean } },
  ) => {
    expect(input.input).toEqual({ limitsOnly: true });
    fixture.refreshed.push(input.environmentId);
    return Promise.resolve();
  },
}));

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../state/atom-registry";
import { launchFreshAtom } from "../state/launch-fresh";
import { environmentPresentations } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { installSubscriptionUsageRefresh } from "./useSubscriptionUsage";
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };
import * as effectOption from "effect/Option" with { rstest: "importActual" };

const registry = appAtomRegistry as AtomRegistry.AtomRegistry;
const catalogAtom = environmentCatalog.catalogValueAtom as unknown as Atom.Writable<{
  isReady: boolean;
}>;
const presentationsAtom = environmentPresentations.presentationsAtom as unknown as Atom.Writable<
  Map<string, { connection: { phase: string } }>
>;

const shellAtom = (environmentId: EnvironmentId) =>
  environmentShell.stateValueAtom(environmentId) as unknown as Atom.Writable<{
    status: string;
    error: Option.Option<string>;
  }>;

const connected = EnvironmentId.make("env-connected");
const connecting = EnvironmentId.make("env-connecting");
const syncing = EnvironmentId.make("env-syncing");
const failed = EnvironmentId.make("env-failed");

describe("installSubscriptionUsageRefresh", () => {
  it("refreshes connected environments once the catalog is ready and the app is active", async () => {
    fixture.appState = "background";
    fixture.widgetInstalled = true;
    fixture.refreshed = [];
    registry.set(catalogAtom, { isReady: false });
    registry.set(
      presentationsAtom,
      new Map([
        [connected, { connection: { phase: "connected" } }],
        [connecting, { connection: { phase: "connecting" } }],
        [syncing, { connection: { phase: "connected" } }],
        [failed, { connection: { phase: "connected" } }],
      ]),
    );
    registry.set(shellAtom(connected), { status: "live", error: Option.none() });
    // A shell that failed never goes live; its quotas still refresh.
    registry.set(shellAtom(failed), { status: "cached", error: Option.some("Shell failed") });

    const dispose = installSubscriptionUsageRefresh();
    registry.set(catalogAtom, { isReady: true });
    // Backgrounded: nothing refreshes yet.
    expect(fixture.refreshed).toEqual([]);

    fixture.appState = "active";
    for (const listener of fixture.appStateListeners) listener();
    await Promise.resolve();
    // Each refresh asks the host for a session first, which a launch's live rows must not wait for.
    expect(fixture.refreshed).toEqual([]);
    registry.set(launchFreshAtom as Atom.Writable<boolean>, true);
    expect(fixture.refreshed).toEqual([connected, failed]);

    // The refresh waits for the thread list, so it never competes with it on a cold start.
    registry.set(shellAtom(syncing), { status: "live", error: Option.none() });
    expect(fixture.refreshed).toEqual([connected, failed, syncing]);

    dispose();
    expect(fixture.appStateListeners.size).toBe(0);
    expect(fixture.widgetListeners.size).toBe(0);
  });

  it("skips quota refreshes when no SubscriptionUsage widget is installed", async () => {
    fixture.appState = "active";
    fixture.widgetInstalled = false;
    fixture.refreshed = [];
    registry.set(catalogAtom, { isReady: true });
    registry.set(presentationsAtom, new Map([[connected, { connection: { phase: "connected" } }]]));
    registry.set(shellAtom(connected), { status: "live", error: Option.none() });

    const dispose = installSubscriptionUsageRefresh();
    await Promise.resolve();
    expect(fixture.refreshed).toEqual([]);

    fixture.appState = "background";
    for (const listener of fixture.appStateListeners) listener();
    fixture.appState = "active";
    for (const listener of fixture.appStateListeners) listener();
    await Promise.resolve();
    expect(fixture.refreshed).toEqual([]);

    dispose();
    expect(fixture.appStateListeners.size).toBe(0);
    expect(fixture.widgetListeners.size).toBe(0);
  });
});
