import { describe, expect, it, rs } from "@rstest/core";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import type { PreviewStreamControl } from "../preview/serverBrowserStream.ts";
import { msg } from "gt-i18n";

import {
  blockedAddressDetail,
  browserAdmitted,
  browserMount,
  browserNavigationPolicy,
  mobileBrowserBinding,
  mobileBrowserLifetimeKey,
  mobileBrowserTab,
  mobileBrowserViewData,
  previewAddress,
  tunnelNavigationRules,
  type MobileBrowserState,
} from "./browser.ts";
import { capabilityHandlers } from "./capabilities.ts";
import { createPluginRuntimeClient } from "./client.ts";
import {
  pluginRuntimeContributions,
  readPluginRuntimeSelection,
  readSharedPluginRuntimeSelection,
} from "./contributions.ts";
import { createPluginRuntimeHost } from "./host.ts";
import type { BrowserViewData, PluginRuntimeMount } from "./protocol.ts";

const you: PreviewStreamControl = {
  canOperate: true,
  controller: "you",
  generation: 1,
  dialog: null,
};
const web = {
  entry: "/federation/installed/" + "a".repeat(64) + "/web/mf-manifest.json",
  expose: "./ui",
};
const release = (pluginId: string, releaseId: string, contributions: ReadonlyArray<object>) => ({
  format: 1,
  pluginId,
  releaseId,
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  effectVersion: "4.0.0",
  contributions,
  artifacts: { web },
});
const selection = (denied: ReadonlyArray<string>) => ({
  format: 1,
  plugins: [
    {
      enabled: true,
      release: release("example/lens", "1", [
        { localId: "bar", kind: "browser.toolbar", order: 0 },
        { localId: "more", kind: "browser.menu", order: 1 },
        ...(denied.length > 0
          ? [{ localId: "deny", kind: "browser.navigation.deny", order: 2, origins: denied }]
          : []),
      ]),
    },
    {
      enabled: true,
      release: release("example/notes", "1", [{ localId: "p", kind: "browser.panel", order: 0 }]),
    },
  ],
});

/** A streamed tab the user controls, its host and a runtime client, joined as the WebView joins them. */
function connect(
  overrides: Partial<MobileBrowserState> = {},
  denied = ["https://blocked.example"],
) {
  const sent: string[] = [];
  let state: MobileBrowserState = {
    tab: mobileBrowserTab({
      tabId: "tab-1",
      navStatus: { _tag: "Success", url: "https://app.example/", title: "App" },
    } as never),
    connection: {},
    streaming: true,
    control: you,
    canOperate: true,
    visible: true,
    ...overrides,
  };
  const binding = mobileBrowserBinding("env", "t", state);
  const listeners = new Set<() => void>();
  const stream = {
    control: () => state.control,
    navigate: (url: string) => void sent.push(`navigate ${url}`),
    reload: () => void sent.push("reload"),
  };
  const policy = browserNavigationPolicy(selection(denied));
  const mount = browserMount({
    scope: { environmentId: "env", projectId: null, threadId: "t" },
    tabId: "tab-1",
    generation: "g1",
    data: mobileBrowserViewData(state, binding),
    admitted: [{ pluginId: "example/lens", releaseId: "1" }],
  });
  const mounts: PluginRuntimeMount[] = [];
  const pushes: BrowserViewData[] = [];
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () =>
      capabilityHandlers(mount, {
        browser: {
          binding: binding!,
          read: () => ({ state, binding: mobileBrowserBinding("env", "t", state) }),
          stream: () => stream,
          denies: policy.denies,
          subscribe: (listener) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
          },
        },
      }),
    send: (message) => client.receive(JSON.stringify(message)),
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.onMount((message) => mounts.push(message.mount));
  client.onBrowser((data) => pushes.push(data));
  client.post({ _tag: "ready" });
  const change = (next: Partial<MobileBrowserState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const navigate = (url: string) => client.request("browser.navigate", { url });
  return { host, client, sent, mounts, pushes, change, navigate, state: () => state };
}

const refused = (reason: string) => ({ status: "refused", reason });

describe("browser extensions on mobile", () => {
  it("dispatches an allowed address and a reload to the stream the user controls", async () => {
    const { sent, navigate, client, mounts } = connect();
    expect(mounts[0]).toMatchObject({
      surface: "browser",
      target: { tabId: "tab-1", generation: "g1" },
      data: {
        renderer: "streamed",
        displayUrl: "https://app.example/",
        control: "human",
        canNavigate: true,
      },
    });
    expect(await navigate("https://docs.example/a")).toEqual({ status: "dispatched" });
    expect(await client.request("browser.reload", {})).toEqual({ status: "dispatched" });
    expect(sent).toEqual(["navigate https://docs.example/a", "reload"]);
  });

  it("refuses what web refuses, and sends nothing for it", async () => {
    const { sent, navigate, change } = connect();
    expect(await navigate("https://blocked.example/x")).toEqual(refused("navigation-policy"));
    expect(await navigate("javascript:alert(1)")).toEqual(refused("invalid-url"));
    expect(await navigate("/relative")).toEqual(refused("invalid-url"));
    change({ control: { ...you, controller: "agent" } });
    expect(await navigate("https://docs.example/")).toEqual(refused("not-controlling"));
    change({ control: you, canOperate: false });
    expect(await navigate("https://docs.example/")).toEqual(refused("permission-denied"));
    change({ canOperate: true, visible: false });
    expect(await navigate("https://docs.example/")).toEqual(refused("inactive"));
    change({ visible: true, streaming: false });
    expect(await navigate("https://docs.example/")).toEqual(refused("stale-target"));
    change({ streaming: true, connection: {} });
    expect(await navigate("https://docs.example/")).toEqual(refused("stale-target"));
    expect(sent).toEqual([]);
  });

  it("refuses a reload with no page and calls from other surfaces' methods", async () => {
    const empty = connect({
      tab: { tabId: "tab-1", url: "", title: "", loading: false, hasPage: false },
    });
    expect(await empty.client.request("browser.reload", {})).toEqual(refused("unavailable"));
    expect(await empty.client.request("page.open", { pageId: "example/lens/x" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(empty.sent).toEqual([]);
  });

  it("pushes what the tab shows, and mounts a reloaded page with the latest", () => {
    const { host, client, pushes, mounts } = connect();
    const first = mounts[0];
    if (first?.surface !== "browser") throw new Error("Expected a browser mount.");
    host.browser({ ...first.data, control: "agent", title: "Docs" });
    expect(pushes.at(-1)).toMatchObject({ control: "agent", title: "Docs" });
    client.post({ _tag: "ready" });
    expect(mounts.at(-1)).toMatchObject({ data: { control: "agent", title: "Docs" } });
  });

  it("keeps a page across a stream restart but not across a tab or a change in what is admitted", () => {
    const lens = { pluginId: "example/lens", releaseId: "1" };
    const notes = { pluginId: "example/notes", releaseId: "2" };
    const key = mobileBrowserLifetimeKey("env", "t", "tab-1", [lens, notes]);
    expect(mobileBrowserLifetimeKey("env", "t", "tab-1", [notes, lens])).toBe(key);
    expect(mobileBrowserLifetimeKey("env", "t", "tab-2", [lens, notes])).not.toBe(key);
    expect(mobileBrowserLifetimeKey("env", "t", "tab-1", [lens])).not.toBe(key);
    expect(
      mobileBrowserLifetimeKey("env", "t", "tab-1", [{ ...lens, releaseId: "3" }, notes]),
    ).not.toBe(key);
    expect(mobileBrowserLifetimeKey("env", "t", null, [lens])).toBeNull();
  });

  it("admits only releases running here exactly as listed that serve a browser placement", () => {
    const contributions = pluginRuntimeContributions(selection([]));
    expect(
      contributions.map(({ id, surface, browserPlacement }) => [id, surface, browserPlacement]),
    ).toEqual([
      ["example/lens/bar", "browser", "browser.toolbar"],
      ["example/notes/p", "browser", "browser.panel"],
      ["example/lens/more", "browser", "browser.menu"],
    ]);
    const running = (releaseId: string) => ({
      pluginId: "example/lens",
      releaseId,
      available: true,
      hostApiVersion: featureHostCompatibility.hostApiVersion,
      generation: "g",
    });
    const config = (plugins: ReadonlyArray<object>) =>
      ({ environment: { environmentId: "env" }, featurePlugins: plugins }) as never;
    expect(browserAdmitted(config([running("1")]), "env", contributions)).toEqual([
      { pluginId: "example/lens", releaseId: "1" },
    ]);
    expect(browserAdmitted(config([running("2")]), "env", contributions)).toEqual([]);
    expect(browserAdmitted(config([running("1")]), "other", contributions)).toEqual([]);
  });

  it("follows the selection's deny rules and blocks everything when they cannot be read", () => {
    expect(
      browserNavigationPolicy(selection(["https://blocked.example"])).denies(
        "https://blocked.example/a",
      ),
    ).toBe(true);
    expect(browserNavigationPolicy(selection([])).denies("https://blocked.example/a")).toBe(false);
    const unread = browserNavigationPolicy(undefined);
    expect(unread.unavailable).toBe(true);
    expect(unread.denies("https://docs.example/")).toBe(true);
  });

  it("decides a typed address before anything is sent, following the current release's rules", () => {
    const denying = browserNavigationPolicy(selection(["https://blocked.example"]));
    expect(previewAddress("https://docs.example/a", denying)).toEqual({
      status: "open",
      url: "https://docs.example/a",
    });
    expect(previewAddress("https://blocked.example/a?b=1", denying)).toEqual({
      status: "blocked",
      url: "https://blocked.example/a?b=1",
    });
    expect(previewAddress("   ", denying)).toEqual({ status: "invalid" });
    // The next release drops the rule: the same address opens.
    const switched = browserNavigationPolicy(selection([]));
    expect(previewAddress("https://blocked.example/a", switched).status).toBe("open");
    // Until the current selection is read, nothing opens.
    expect(
      previewAddress("https://docs.example/a", browserNavigationPolicy(undefined)).status,
    ).toBe("blocked");
  });

  it("reads a server without a selection as no rules, and an unreadable selection as blocking", async () => {
    const read = async (response: Response) => {
      const fetch = rs.spyOn(globalThis, "fetch").mockResolvedValue(response);
      try {
        const { navigation } = await readPluginRuntimeSelection(
          "https://env.example/",
          new AbortController().signal,
        );
        return tunnelNavigationRules(navigation);
      } finally {
        fetch.mockRestore();
      }
    };
    expect(await read(Response.json(selection(["https://blocked.example"])))).toEqual({
      deniedOrigins: ["https://blocked.example"],
      blocksAll: false,
    });
    // As on desktop, a host with no selection denies nothing.
    expect(await read(new Response(null, { status: 404 }))).toEqual({
      deniedOrigins: [],
      blocksAll: false,
    });
    // A selection that cannot be read fails the read; the mobile clients then block every address.
    await expect(read(Response.json({ format: 1, plugins: "corrupt" }))).rejects.toThrow();
  });

  it("blames an extension only when a rule refused the address, not when the rules are unread", () => {
    const extension = msg("A browser extension blocked this address");
    expect(
      blockedAddressDetail(browserNavigationPolicy(selection(["https://blocked.example"]))),
    ).toBe(extension);
    const unread = blockedAddressDetail(browserNavigationPolicy(undefined));
    expect(unread).not.toBe(extension);
    expect(blockedAddressDetail(browserNavigationPolicy({ format: 1, plugins: "corrupt" }))).toBe(
      unread,
    );
  });

  it("hands a device webview the same rules, refusing everything when they cannot be read", () => {
    expect(
      tunnelNavigationRules(browserNavigationPolicy(selection(["https://blocked.example"]))),
    ).toEqual({
      deniedOrigins: ["https://blocked.example"],
      blocksAll: false,
    });
    expect(tunnelNavigationRules(browserNavigationPolicy(selection([])))).toEqual({
      deniedOrigins: [],
      blocksAll: false,
    });
    expect(tunnelNavigationRules(browserNavigationPolicy(undefined))).toEqual({
      deniedOrigins: [],
      blocksAll: true,
    });
  });
});

// regression: each of a thread screen's plugin views read the selection itself on every config change
describe("a server's plugin selection shared by every view that shows it", () => {
  it("is read once for one config, again for the next, and again after a failed read", async () => {
    const fetch = rs
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json(selection([])));
    try {
      const config = ["the config's plugins"];
      const views = await Promise.all(
        Array.from({ length: 7 }, () =>
          readSharedPluginRuntimeSelection("https://shared.example/", config),
        ),
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(new Set(views).size).toBe(1);
      // Another server, and a changed config on the same one, are each their own read.
      await readSharedPluginRuntimeSelection("https://other.example/", config);
      await readSharedPluginRuntimeSelection("https://shared.example/", [...config]);
      expect(fetch).toHaveBeenCalledTimes(3);

      fetch.mockRejectedValueOnce(new Error("offline"));
      const failed = ["a config read while offline"];
      await expect(
        readSharedPluginRuntimeSelection("https://shared.example/", failed),
      ).rejects.toThrow("offline");
      await readSharedPluginRuntimeSelection("https://shared.example/", failed);
      expect(fetch).toHaveBeenCalledTimes(5);
    } finally {
      fetch.mockRestore();
    }
  });
});
