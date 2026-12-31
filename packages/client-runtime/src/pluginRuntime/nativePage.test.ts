import { describe, expect, it } from "@rstest/core";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import type { ExtensionSettingValue, ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  PLUGIN_SURFACE_HOSTS,
  pluginParityGaps,
  pluginSurfaceParity,
} from "@t3tools/plugin-api/surface-parity";

import { extensionSettingKey } from "../pluginCatalog/extensionSettings.ts";
import { createPluginRuntimeClient } from "./client.ts";
import { pairedRuntimePage, pluginRuntimeContributions } from "./contributions.ts";
import { createPluginRuntimeHost, type PluginRuntimeHandlers } from "./host.ts";
import {
  navigationPageHandlers,
  navigationPageMount,
  type NavigationPageTarget,
} from "./navigationPage.ts";
import { pluginRuntimeDelivery, type PluginRuntimeMount } from "./protocol.ts";
import { settingsPageHandlers, settingsPageMount } from "./settingsPage.ts";

/**
 * A native page on Nitro, which runs no React Native remote: the client opens the same-named web
 * page its native release must pair it with, through that page's own runtime mount and handlers.
 */
const fields: ReadonlyArray<PluginSettingField> = [
  { id: "limit", label: "Limit", kind: "number", default: 5, scopes: ["environment", "project"] },
];
const browserRelease = {
  format: 1,
  pluginId: "t3/notes",
  releaseId: "1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  effectVersion: "4.0.0",
  contributions: [
    { localId: "overview", kind: "navigation.page", title: "Overview", order: 0 },
    { localId: "history", kind: "navigation.page", title: "History", order: 1 },
    { localId: "preferences", kind: "settings.page", title: "Preferences", order: 2, fields },
  ],
  artifacts: {
    web: {
      entry: "/federation/installed/" + "a".repeat(64) + "/web/mf-manifest.json",
      expose: "./ui",
    },
  },
};
const nativeRelease = (pages: ReadonlyArray<string>) => ({
  format: 1,
  pluginId: "t3/notes",
  releaseId: "1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.83",
  effectVersion: "4.0.0",
  runtimeVersion: "1",
  platforms: ["ios", "android"],
  requiredCapabilities: [],
  pages: pages.map((localId) => ({
    localId,
    title: localId,
    presentation: "page",
    locations: ["settings"],
  })),
  artifact: { entry: "native/mf-manifest.json", expose: "./native", container: "notes" },
});
const served = pluginRuntimeContributions({
  format: 1,
  plugins: [{ enabled: true, release: browserRelease }],
});

/** A real runtime client on a real host, through the script the native view injects. */
function connect(mount: PluginRuntimeMount, handlers: PluginRuntimeHandlers) {
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => handlers,
    send: (message) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  const mounted: PluginRuntimeMount[] = [];
  client.onMount((message) => mounted.push(message.mount));
  client.post({ _tag: "ready" });
  return { client, mounted };
}

const refused = { ok: false, code: "forbidden" };

describe("native pages on Nitro", () => {
  it("pairs a native page with the same-named page the server serves", () => {
    expect(pairedRuntimePage(served, "t3/notes/overview")?.surface).toBe("navigation.page");
    expect(pairedRuntimePage(served, "t3/notes/preferences")).toMatchObject({
      surface: "settings.page",
      title: "Preferences",
      fields,
    });
    expect(pairedRuntimePage(served, "t3/notes/missing")).toBeNull();
    expect(pairedRuntimePage(served, "t3/other/overview")).toBeNull();
    const disabled = pluginRuntimeContributions({
      format: 1,
      plugins: [{ enabled: false, release: browserRelease }],
    });
    expect(pairedRuntimePage(disabled, "t3/notes/overview")).toBeNull();
  });

  it("reads, saves and resets a settings-paired page's values in its project", async () => {
    const page = pairedRuntimePage(served, "t3/notes/preferences")!;
    const project = ProjectId.make("p");
    let saved: Record<string, ExtensionSettingValue> = {
      [extensionSettingKey(page.id, "limit", null)]: 8,
      [extensionSettingKey(page.id, "limit", ProjectId.make("other"))]: 1,
    };
    const patches: ServerSettingsPatch[] = [];
    const mount = settingsPageMount({
      contributionId: page.id,
      environmentId: "env",
      projectId: project,
      fields: page.fields!,
      saved,
      writable: true,
    });
    const { client, mounted } = connect(
      mount,
      settingsPageHandlers({
        mount,
        permitted: () => true,
        open: () => false,
        persist: async (patch) => {
          patches.push(patch);
          const next = { ...saved };
          for (const [key, value] of Object.entries(patch.extensionSettings ?? {}))
            if (value === null) delete next[key];
            else next[key] = value;
          saved = next;
          return saved;
        },
      }),
    );
    // The environment's value applies here; another project's value does not leak in.
    expect(mounted).toEqual([
      {
        surface: "settings.page",
        contributionId: "t3/notes/preferences",
        scope: { environmentId: "env", projectId: "p" },
        fields,
        values: { limit: { value: 8, source: "environment" } },
        writable: true,
      },
    ]);
    expect(await client.request("settings.set", { fieldId: "limit", value: 3 })).toEqual({
      ok: true,
      setting: { value: 3, source: "project" },
    });
    expect(saved[extensionSettingKey(page.id, "limit", project)]).toBe(3);
    expect(await client.request("settings.reset", { fieldId: "limit" })).toEqual({
      ok: true,
      setting: { value: 8, source: "environment" },
    });
    expect(saved[extensionSettingKey(page.id, "limit", project)]).toBeUndefined();
    expect(saved[extensionSettingKey(page.id, "limit", ProjectId.make("other"))]).toBe(1);
    // It may change only its own declared fields, open only its own plugin's pages, which this
    // client declines here, and reach nothing a code view may.
    expect(await client.request("settings.set", { fieldId: "other", value: 1 })).toEqual(refused);
    expect(await client.request("page.open", { pageId: "t3/notes/overview" })).toBe(false);
    expect(await client.request("page.open", { pageId: "t3/other/overview" })).toEqual(refused);
    expect(await client.request("pullRequest.readRevisionFile", { path: "a.ts" })).toEqual(refused);
    expect(patches).toHaveLength(2);
  });

  it("saves nothing from a settings-paired page on a read-only connection", async () => {
    const page = pairedRuntimePage(served, "t3/notes/preferences")!;
    const persisted: unknown[] = [];
    const mount = settingsPageMount({
      contributionId: page.id,
      environmentId: "env",
      projectId: null,
      fields: page.fields!,
      saved: {},
      writable: false,
    });
    const { client, mounted } = connect(
      mount,
      settingsPageHandlers({
        mount,
        permitted: () => false,
        open: () => false,
        persist: async (patch) => {
          persisted.push(patch);
          return {};
        },
      }),
    );
    expect(mounted[0]).toMatchObject({ values: { limit: { value: 5, source: "default" } } });
    expect(await client.request("settings.set", { fieldId: "limit", value: 2 })).toEqual(refused);
    expect(await client.request("settings.reset", { fieldId: "limit" })).toEqual(refused);
    expect(persisted).toEqual([]);
  });

  it("opens a navigation-paired page in its scope and pushes only its plugin's served pages", async () => {
    const page = pairedRuntimePage(served, "t3/notes/overview")!;
    const mount = navigationPageMount({
      contributionId: page.id,
      scope: { environmentId: "env", projectId: "p", threadId: "t" },
    })!;
    const pushed: NavigationPageTarget[] = [];
    const { client, mounted } = connect(
      mount,
      navigationPageHandlers({
        mount,
        // As Nitro's PluginPageScreen: only a page this environment serves is pushed.
        open: (target) => {
          if (!pairedRuntimePage(served, `${target.pluginId}/${target.pageId}`)) return false;
          pushed.push(target);
          return true;
        },
      }),
    );
    expect(mounted).toEqual([mount]);
    expect(await client.request("page.open", { pageId: "t3/notes/history" })).toBe(true);
    // A sibling that pairs with a settings page opens too, on the same stack.
    expect(await client.request("page.open", { pageId: "t3/notes/preferences" })).toBe(true);
    expect(await client.request("page.open", { pageId: "t3/notes/missing" })).toBe(false);
    expect(pushed).toEqual([
      { pluginId: "t3/notes", pageId: "history", scope: mount.scope },
      { pluginId: "t3/notes", pageId: "preferences", scope: mount.scope },
    ]);
    // Another plugin's page, settings writes and code view reads are refused before the client.
    expect(await client.request("page.open", { pageId: "t3/other/overview" })).toEqual(refused);
    expect(await client.request("settings.set", { fieldId: "limit", value: 1 })).toEqual(refused);
    expect(await client.request("projectCode.query", { input: {} })).toEqual(refused);
    expect(pushed).toHaveLength(2);
  });

  it("counts a native page as hosted on Nitro only through an operational paired page", () => {
    const nitroHost = (pages: ReadonlyArray<string>) =>
      pluginSurfaceParity([nativeRelease(pages), browserRelease])
        .filter(({ kind }) => kind.startsWith("native.page"))
        .map(({ id, kind, hosts }) => ({ id, kind, nitro: hosts["mobile-nitro"] }));
    expect(nitroHost(["overview", "preferences"])).toEqual([
      { id: "t3/notes/overview", kind: "native.page", nitro: "web-runtime" },
      { id: "t3/notes/preferences", kind: "native.page", nitro: "web-runtime" },
    ]);
    // Nothing grants Nitro a native page but an operational paired page.
    expect(PLUGIN_SURFACE_HOSTS["native.page"]["mobile-nitro"]).toBeNull();
    expect(PLUGIN_SURFACE_HOSTS["navigation.page"]["mobile-nitro"]).toBe("web-runtime");
    expect(PLUGIN_SURFACE_HOSTS["settings.page"]["mobile-nitro"]).toBe("web-runtime");
    // Unpaired, no client has a page to open.
    expect(
      pluginParityGaps([nativeRelease(["missing"]), browserRelease]).filter(({ kind }) =>
        kind.startsWith("native.page"),
      ),
    ).toEqual([
      {
        id: "t3/notes/missing",
        kind: "native.page:unpaired",
        clients: ["web", "desktop", "mobile", "mobile-nitro"],
      },
    ]);
  });
});
