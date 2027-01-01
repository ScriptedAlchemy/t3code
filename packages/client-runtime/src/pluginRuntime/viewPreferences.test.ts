import { describe, expect, it, rs } from "@rstest/core";

import { capabilityHandlers, type PluginCapabilityServices } from "./capabilities.ts";
import { createPluginRuntimeClient } from "./client.ts";
import { createPluginRuntimeHost } from "./host.ts";
import type { PluginRuntimeInbound, ViewMount } from "./protocol.ts";
import { pluginRuntimeDelivery } from "./protocol.ts";
import {
  createViewPreferenceStore,
  latestTextSaver,
  VIEW_PREFERENCE_LIMITS,
  viewPreferenceSaver,
  writeViewPreference,
  type ViewPreferenceSnapshot,
} from "./viewPreferences.ts";

const LINKED = "t3/linked-items";

/** The saved choices a sent mount carried, if it was a host view's. */
const mountedPreferences = (message: PluginRuntimeInbound | undefined) =>
  message?._tag === "mount" && "preferences" in message.mount
    ? message.mount.preferences
    : undefined;
const OTHER = "acme/other";

/** A device's saved file, which outlives every store made over it, as a relaunch does. */
function disk(initial: string | null = null) {
  let text = initial;
  let saves = 0;
  return {
    storage: {
      load: async () => text,
      save: (next: string) => {
        text = next;
        saves += 1;
      },
    },
    text: () => text,
    saves: () => saves,
  };
}

function linkedItemsMount(preferences: ViewPreferenceSnapshot): ViewMount {
  return {
    surface: "view",
    view: "thread.linked-items",
    scope: { environmentId: "env", projectId: "p", threadId: "t" },
    data: { items: [] },
    admitted: [{ pluginId: LINKED, releaseId: "v3" }],
    preferences,
  };
}

/**
 * A real runtime client and host joined through the exact script the native view injects, with the
 * handlers the apps build: the shared capabilities' handlers from the client's services.
 */
function connect(
  mount: ViewMount,
  services: PluginCapabilityServices,
  sent: Array<PluginRuntimeInbound> = [],
) {
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => capabilityHandlers(mount, services),
    send: (message: PluginRuntimeInbound) => {
      sent.push(message);
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.post({ _tag: "ready" });
  return { host, client, sent };
}

describe("plugin view preferences", () => {
  it("keeps a plugin's choice across a relaunch, through the page's bridge", async () => {
    const device = disk();
    const store = createViewPreferenceStore(device.storage);
    await store.ready;
    const page = connect(linkedItemsMount(store.snapshot("env", [LINKED])), {
      views: { preferences: store },
    });
    expect(
      await page.client.request("view.setPreference", {
        pluginId: LINKED,
        key: "sort",
        value: "title",
      }),
    ).toEqual({ ok: true });
    expect(
      await page.client.request("view.setPreference", {
        pluginId: LINKED,
        key: "hidden:t",
        value: ["merged"],
      }),
    ).toEqual({ ok: true });

    // The app quits; a new launch reads the same file before the page mounts.
    const relaunched = createViewPreferenceStore(device.storage);
    await relaunched.ready;
    expect(relaunched.snapshot("env", [LINKED])).toEqual({
      [LINKED]: { sort: "title", "hidden:t": ["merged"] },
    });
    const sent: PluginRuntimeInbound[] = [];
    connect(
      linkedItemsMount(relaunched.snapshot("env", [LINKED])),
      { views: { preferences: relaunched } },
      sent,
    );
    const mounted = sent.find((message) => message._tag === "mount");
    expect(mountedPreferences(mounted)).toEqual({
      [LINKED]: { sort: "title", "hidden:t": ["merged"] },
    });
  });

  it("refuses a plugin the mount did not admit, at the host and at the client's store", async () => {
    const device = disk();
    const store = createViewPreferenceStore(device.storage);
    await store.ready;
    const page = connect(linkedItemsMount(store.snapshot("env", [LINKED])), {
      views: { preferences: store },
    });
    // Plugin code shares the page, so any of it may name another plugin.
    expect(
      await page.client.request("view.setPreference", { pluginId: OTHER, key: "sort", value: 1 }),
    ).toEqual({ ok: false, code: "forbidden" });
    // Even if a host admitted it, the client saves only for the plugins it handed the page.
    expect(
      await viewPreferenceSaver(store, "env", [LINKED])({ pluginId: OTHER, key: "k" }),
    ).toEqual({ ok: false, code: "refused" });
    expect(store.snapshot("env", [LINKED, OTHER])).toEqual({ [LINKED]: {}, [OTHER]: {} });
    expect(device.saves()).toBe(0);
  });

  it("answers unavailable when the client keeps no choices, and saves nothing", async () => {
    const page = connect(linkedItemsMount({}), {});
    expect(
      await page.client.request("view.setPreference", { pluginId: LINKED, key: "sort", value: 1 }),
    ).toEqual({ ok: false, code: "unavailable" });
  });

  it("saves a thread-details choice in the mount's own environment", async () => {
    const store = createViewPreferenceStore(disk().storage);
    await store.ready;
    const details: ViewMount = {
      surface: "view",
      view: "thread.details",
      scope: { environmentId: "env-b", projectId: "p", threadId: null },
      data: { projectName: null, workingDirectory: null },
      admitted: [{ pluginId: LINKED, releaseId: "v3" }],
    };
    const page = connect(details, { views: { preferences: store } });
    expect(
      await page.client.request("view.setPreference", { pluginId: LINKED, key: "open", value: 1 }),
    ).toEqual({ ok: true });
    expect(store.snapshot("env-b", [LINKED])).toEqual({ [LINKED]: { open: 1 } });
    expect(store.snapshot("env", [LINKED])).toEqual({ [LINKED]: {} });
  });

  it("keeps each environment's and plugin's choices apart, and forgets a removed environment", async () => {
    const store = createViewPreferenceStore(disk().storage);
    await store.ready;
    expect(store.set("env", LINKED, "sort", "title")).toBe(true);
    expect(store.set("other-env", LINKED, "sort", "repository")).toBe(true);
    expect(store.set("env", OTHER, "sort", "x")).toBe(true);
    expect(store.snapshot("env", [LINKED])).toEqual({ [LINKED]: { sort: "title" } });
    expect(store.snapshot("other-env", [LINKED])).toEqual({ [LINKED]: { sort: "repository" } });
    store.eraseEnvironment("env");
    expect(store.snapshot("env", [LINKED, OTHER])).toEqual({ [LINKED]: {}, [OTHER]: {} });
    expect(store.snapshot("other-env", [LINKED])).toEqual({ [LINKED]: { sort: "repository" } });
  });

  it("applies saves made before the file loaded on top of what it held", async () => {
    let finish!: (text: string | null) => void;
    let saved: string | null = null;
    const store = createViewPreferenceStore({
      load: () => new Promise((resolve) => (finish = resolve)),
      save: (text) => (saved = text),
    });
    expect(store.set("env", LINKED, "sort", "title")).toBe(true);
    expect(saved).toBeNull();
    finish(JSON.stringify({ version: 1, environments: { env: { [LINKED]: { query: "fix" } } } }));
    await store.ready;
    expect(store.snapshot("env", [LINKED])).toEqual({ [LINKED]: { query: "fix", sort: "title" } });
    expect(JSON.parse(saved!)).toEqual({
      version: 1,
      environments: { env: { [LINKED]: { query: "fix", sort: "title" } } },
    });
  });

  it("leaves the file alone when it cannot be read, keeping new choices in memory", async () => {
    const file = JSON.stringify({ version: 1, environments: { env: { [LINKED]: { q: "fix" } } } });
    let saves = 0;
    const failing = createViewPreferenceStore({
      load: async () => Promise.reject(new Error("read failed")),
      save: () => void (saves += 1),
    });
    expect(failing.set("env", LINKED, "sort", "title")).toBe(true);
    await failing.ready;
    expect(failing.set("other-env", LINKED, "sort", "repository")).toBe(true);
    failing.eraseEnvironment("other-env");
    expect(failing.snapshot("env", [LINKED])).toEqual({ [LINKED]: { sort: "title" } });
    expect(saves).toBe(0);
    // The next launch reads the untouched file.
    const relaunched = createViewPreferenceStore(disk(file).storage);
    await relaunched.ready;
    expect(relaunched.snapshot("env", [LINKED])).toEqual({ [LINKED]: { q: "fix" } });
  });

  it("writes the newest text last, one write at a time, after a slow or failed write", async () => {
    const written: string[] = [];
    const finishers: Array<(failed?: boolean) => void> = [];
    let active = 0;
    let most = 0;
    const save = latestTextSaver(
      (text) =>
        new Promise<void>((resolve, reject) => {
          active += 1;
          most = Math.max(most, active);
          finishers.push((failed) => {
            active -= 1;
            if (failed) return reject(new Error("disk full"));
            written.push(text);
            resolve();
          });
        }),
      0,
    );
    rs.useFakeTimers();
    // Runs the saver's due timer and lets each settled write reach the next.
    const tick = () => rs.advanceTimersByTimeAsync(0);
    save("first");
    await tick();
    save("second");
    await tick();
    save("third");
    await tick();
    expect(finishers).toHaveLength(1);
    finishers[0]!(true);
    await tick();
    expect(finishers).toHaveLength(2);
    finishers[1]!();
    await tick();
    expect(written).toEqual(["third"]);
    expect(most).toBe(1);
    save("fourth");
    await tick();
    finishers[2]!();
    await tick();
    expect(written).toEqual(["third", "fourth"]);
    rs.useRealTimers();
  });

  it("refuses keys and values past the limits, and values that are not JSON", () => {
    expect(writeViewPreference({}, "", 1)).toBeNull();
    expect(writeViewPreference({}, "k".repeat(VIEW_PREFERENCE_LIMITS.keyChars + 1), 1)).toBeNull();
    expect(writeViewPreference({}, "k", "x".repeat(VIEW_PREFERENCE_LIMITS.valueChars))).toBeNull();
    expect(writeViewPreference({}, "k", 10n)).toBeNull();
    const full = Object.fromEntries(
      Array.from({ length: VIEW_PREFERENCE_LIMITS.keysPerPlugin }, (_, i) => [`k${i}`, i]),
    );
    expect(writeViewPreference(full, "one-more", 1)).toBeNull();
    // An existing key can still change, and a removal always applies.
    expect(writeViewPreference(full, "k0", 5)?.k0).toBe(5);
    expect(writeViewPreference({ k: 1 }, "k", undefined)).toEqual({});
  });

  it("reads an unreadable or foreign file as nothing saved", async () => {
    for (const text of ["not json", "[]", JSON.stringify({ environments: { env: { p: [1] } } })]) {
      const store = createViewPreferenceStore(disk(text).storage);
      await store.ready;
      expect(store.snapshot("env", ["p"])).toEqual({ p: {} });
    }
  });

  it("sends a mounted page what the client kept, and a reloaded page mounts with it", () => {
    const sent: PluginRuntimeInbound[] = [];
    const page = connect(
      linkedItemsMount({ [LINKED]: {} }),
      { views: { preferences: { set: () => true } } },
      sent,
    );
    const updates: unknown[] = [];
    page.client.onViewPreferences((preferences) => updates.push(preferences));
    page.host.viewPreferences({ [LINKED]: { sort: "title" } });
    expect(updates).toEqual([{ [LINKED]: { sort: "title" } }]);
    page.client.post({ _tag: "ready" });
    const remounted = sent.filter((message) => message._tag === "mount").at(-1);
    expect(mountedPreferences(remounted)).toEqual({ [LINKED]: { sort: "title" } });
  });
});
