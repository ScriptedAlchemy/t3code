import { describe, expect, it } from "@rstest/core";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import type { ExtensionSettingValue } from "@t3tools/contracts/settings";

import { extensionSettingKey } from "../pluginCatalog/extensionSettings.ts";
import { createPluginRuntimeClient } from "./client.ts";
import { createPluginRuntimeHost } from "./host.ts";
import {
  answerFeatureInvoke,
  featureBridgeContext,
  type FeatureBridgeContext,
  type FeatureInvokeParams,
} from "./featureBridge.ts";
import {
  settingsPageAdmitted,
  settingsPageHandlers,
  settingsPageMount,
  settingsPageRefresh,
  settingsPageSibling,
} from "./settingsPage.ts";

const PAGE = "t3/notes/preferences";
const release = { pluginId: "t3/notes", releaseId: "r1", hostApiVersion: "1" };
const running = (pluginId: string, releaseId: string) => ({
  pluginId,
  releaseId,
  hostApiVersion: "1",
  available: true,
  generation: "g1",
  operations: [
    { localId: "stats", version: "1", scope: "environment", access: "read" },
    { localId: "usage", version: "1", scope: "project", access: "read" },
  ],
});
const config = {
  environment: { environmentId: "env" },
  featurePlugins: [running("t3/notes", "r1"), running("t3/other", "r9")],
} as unknown as NonNullable<Parameters<typeof featureBridgeContext>[0]["config"]>;
const served = [
  {
    id: PAGE,
    pluginId: "t3/notes",
    releaseId: "r1",
    surface: "settings.page" as const,
    title: "",
    order: 0,
  },
];
const project = ProjectId.make("p");
const fields: ReadonlyArray<PluginSettingField> = [
  { id: "limit", label: "Limit", kind: "number", default: 5, scopes: ["environment", "project"] },
  { id: "global", label: "Global", kind: "boolean", default: false, scopes: ["environment"] },
];
const envKey = extensionSettingKey(PAGE, "limit", null);
const projectKey = extensionSettingKey(PAGE, "limit", project);

/** The environment's saved settings, kept and answered as the server does. */
function server(initial: Record<string, ExtensionSettingValue> = { [envKey]: 8 }) {
  let saved = initial;
  return {
    get saved() {
      return saved;
    },
    /** Another client saves. */
    save(key: string, value: ExtensionSettingValue | null) {
      const next = { ...saved };
      if (value === null) delete next[key];
      else next[key] = value;
      saved = next;
    },
  };
}

/** One settings page, connected to a real host as the WebView would be. */
function open(
  store: ReturnType<typeof server>,
  options: {
    readonly projectId?: ProjectId | null;
    readonly writable?: boolean;
    readonly drops?: boolean;
    readonly ready?: boolean;
  } = {},
) {
  let permitted = options.writable ?? true;
  const projectId = options.projectId ?? null;
  // As useFeatureBridge builds it: only the page's own release is admitted.
  const feature = (canRead = true): FeatureBridgeContext | undefined =>
    featureBridgeContext({
      owner: { environmentId: "env", projectId, threadId: null },
      config,
      admitted: settingsPageAdmitted(served, PAGE),
      canRead,
      canReadFiles: false,
    });
  let canRead = true;
  const reads: FeatureInvokeParams[] = [];
  const opened: string[] = [];
  let shown = true;
  const mount = settingsPageMount({
    contributionId: PAGE,
    environmentId: "env",
    projectId,
    fields,
    saved: store.saved,
    writable: options.writable ?? true,
    feature: feature(),
  });
  const pushed: unknown[] = [];
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => ({
      "feature.invoke": (params, signal) =>
        answerFeatureInvoke(feature(canRead) ?? null, params, signal, async (sent, generation) => {
          reads.push(sent);
          return { ok: true, value: { generation, input: sent.input } };
        }),
      ...settingsPageHandlers({
        mount,
        permitted: () => permitted,
        persist: async (patch) => {
          if (options.drops) return store.saved;
          for (const [key, value] of Object.entries(patch.extensionSettings ?? {}))
            store.save(key, value);
          return store.saved;
        },
        open: (pageId) => {
          opened.push(pageId);
          return true;
        },
        isShown: () => shown,
      }),
    }),
    send: (message) => client.receive(JSON.stringify(message)),
    onState: () => {},
  });
  const client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  const mounted: unknown[] = [];
  client.onMount((message) => mounted.push(message.mount));
  client.onSettings((values) => pushed.push(values));
  if (options.ready !== false) client.post({ _tag: "ready" });
  return {
    mount,
    host,
    client,
    reads,
    opened,
    pushed,
    mounted,
    revoke: () => (permitted = false),
    hide: () => (shown = false),
    revokeReads: () => (canRead = false),
    /** What the client sends after a save from anywhere. */
    refresh: () => host.settings(settingsPageRefresh(mount, store.saved)),
  };
}

const refused = (code: string) => ({ ok: false, code });

describe("plugin settings page bridge", () => {
  it("saves, resets and reopens a project page", async () => {
    const store = server();
    const page = open(store, { projectId: project });
    expect(page.mount.values.limit).toEqual({ value: 8, source: "environment" });
    expect(await page.client.request("settings.set", { fieldId: "limit", value: 3 })).toEqual({
      ok: true,
      setting: { value: 3, source: "project" },
    });
    expect(store.saved).toEqual({ [envKey]: 8, [projectKey]: 3 });
    expect(open(store, { projectId: project }).mount.values.limit).toEqual({
      value: 3,
      source: "project",
    });
    expect(await page.client.request("settings.reset", { fieldId: "limit" })).toEqual({
      ok: true,
      setting: { value: 8, source: "environment" },
    });
    expect(store.saved).toEqual({ [envKey]: 8 });
    expect(open(store, { projectId: project }).mount.values.limit).toEqual({
      value: 8,
      source: "environment",
    });
  });

  it("saves, resets and reopens an environment page without touching a project's value", async () => {
    const store = server({ [envKey]: 8, [projectKey]: 2 });
    const page = open(store);
    expect(page.mount.values).toEqual({
      limit: { value: 8, source: "environment" },
      global: { value: false, source: "default" },
    });
    expect(await page.client.request("settings.set", { fieldId: "global", value: true })).toEqual({
      ok: true,
      setting: { value: true, source: "environment" },
    });
    expect(await page.client.request("settings.reset", { fieldId: "limit" })).toEqual({
      ok: true,
      setting: { value: 5, source: "default" },
    });
    expect(store.saved).toEqual({
      [projectKey]: 2,
      [extensionSettingKey(PAGE, "global", null)]: true,
    });
    expect(open(store).mount.values).toEqual({
      limit: { value: 5, source: "default" },
      global: { value: true, source: "environment" },
    });
    expect(open(store, { projectId: project }).mount.values.limit).toEqual({
      value: 2,
      source: "project",
    });
  });

  it("shows a save from another client, even one made before the page was ready", () => {
    const store = server();
    const page = open(store, { projectId: project, ready: false });
    store.save(envKey, 9);
    page.refresh();
    // Not yet ready: the page opens with what applies now instead.
    expect(page.pushed).toEqual([]);
    page.client.post({ _tag: "ready" });
    expect(page.mounted).toEqual([
      expect.objectContaining({
        values: expect.objectContaining({ limit: { value: 9, source: "environment" } }),
      }),
    ]);
    store.save(projectKey, 4);
    page.refresh();
    expect(page.pushed).toEqual([
      expect.objectContaining({ limit: { value: 4, source: "project" } }),
    ]);
    page.host.dispose();
    page.refresh();
    expect(page.pushed).toHaveLength(1);
  });

  it("refuses writes the page may not make, and saves nothing for them", async () => {
    const store = server();
    const page = open(store, { projectId: project });
    expect(await page.client.request("settings.set", { fieldId: "other", value: 1 })).toEqual(
      refused("forbidden"),
    );
    expect(await page.client.request("settings.set", { fieldId: "limit", value: "many" })).toEqual(
      refused("invalid-input"),
    );
    // Declared for the environment only, and this page is open on a project.
    expect(await page.client.request("settings.set", { fieldId: "global", value: true })).toEqual(
      refused("invalid-input"),
    );
    // A settings page cannot reach what a code view may.
    expect(await page.client.request("pullRequest.readRevisionFile", { path: "src/a.ts" })).toEqual(
      refused("forbidden"),
    );
    page.revoke();
    expect(await page.client.request("settings.set", { fieldId: "limit", value: 2 })).toEqual(
      refused("forbidden"),
    );
    expect(store.saved).toEqual({ [envKey]: 8 });
    const readOnly = open(store, { writable: false });
    expect(await readOnly.client.request("settings.reset", { fieldId: "limit" })).toEqual(
      refused("forbidden"),
    );
    expect(store.saved).toEqual({ [envKey]: 8 });
  });

  it("reports a write the server did not keep", async () => {
    const page = open(server(), { drops: true });
    expect(await page.client.request("settings.set", { fieldId: "limit", value: 4 })).toEqual(
      refused("unavailable"),
    );
  });

  it("reads only its own release's operations, in its own scope, while it may", async () => {
    const read = (
      page: ReturnType<typeof open>,
      overrides: Readonly<Record<string, unknown>> & { readonly localId?: string } = {},
    ) => {
      const { localId = "stats", ...rest } = overrides;
      const scoped = localId === "usage";
      return page.client.request("feature.invoke", {
        identity: release,
        operation: {
          localId,
          version: "1",
          scope: scoped ? "project" : "environment",
          access: "read",
        },
        input: { q: 1 },
        scope: scoped
          ? { type: "project", environmentId: "env", projectId: "p" }
          : { type: "environment", environmentId: "env" },
        ...rest,
      } as FeatureInvokeParams);
    };
    const environment = open(server());
    const onProject = open(server(), { projectId: project });
    const answer = { ok: true, value: { generation: "g1", input: { q: 1 } } };
    expect(await read(environment)).toEqual(answer);
    expect(await read(onProject, { localId: "usage" })).toEqual(answer);
    expect(await read(onProject)).toEqual(answer);
    const refusedRead = (code: string) => ({ ok: false, code, retryable: false });
    // An environment page names no project, and a project page no other project or thread.
    expect(await read(environment, { localId: "usage" })).toEqual(refusedRead("invalid-scope"));
    expect(
      await read(onProject, {
        localId: "usage",
        scope: { type: "project", environmentId: "env", projectId: "q" },
      }),
    ).toEqual(refusedRead("invalid-scope"));
    expect(
      await read(onProject, {
        scope: { environmentId: "env", projectId: "p", threadId: "t" },
      }),
    ).toEqual(refusedRead("invalid-scope"));
    // Another plugin's release is not this page's, even while it runs.
    expect(
      await read(onProject, {
        identity: { pluginId: "t3/other", releaseId: "r9", hostApiVersion: "1" },
      }),
    ).toEqual(refusedRead("unavailable"));
    // A release replaced since the page opened.
    expect(await read(onProject, { identity: { ...release, releaseId: "r0" } })).toEqual(
      refusedRead("incompatible"),
    );
    onProject.revokeReads();
    expect(await read(onProject)).toEqual(refusedRead("forbidden"));
    expect(environment.reads.length + onProject.reads.length).toBe(3);
    // A page whose plugin is not served admits no release, so it reads nothing.
    expect(settingsPageAdmitted([], PAGE)).toEqual([]);
  });

  it("opens only another page of its own plugin and release", async () => {
    const page = open(server());
    expect(await page.client.request("page.open", { pageId: "t3/notes/advanced" })).toBe(true);
    expect(await page.client.request("page.open", { pageId: "t3/other/advanced" })).toEqual(
      refused("forbidden"),
    );
    expect(await page.client.request("page.open", { pageId: "t3/notes/a/b" })).toEqual(
      refused("forbidden"),
    );
    expect(page.opened).toEqual(["t3/notes/advanced"]);
    // Back is removing the page, or the sibling it opened covers it.
    page.hide();
    expect(await page.client.request("page.open", { pageId: "t3/notes/advanced" })).toBe(false);
    expect(page.opened).toEqual(["t3/notes/advanced"]);
    const entry = (
      id: string,
      releaseId: string,
      surface: "settings.page" | "navigation.page",
    ) => ({
      id,
      pluginId: "t3/notes",
      releaseId,
      surface,
      title: id,
      order: 0,
    });
    const served = [
      entry(PAGE, "r1", "settings.page"),
      entry("t3/notes/advanced", "r1", "settings.page"),
      entry("t3/notes/board", "r1", "navigation.page"),
      entry("t3/notes/old", "r0", "settings.page"),
    ];
    expect(settingsPageSibling(served, page.mount, "t3/notes/advanced")?.id).toBe(
      "t3/notes/advanced",
    );
    expect(settingsPageSibling(served, page.mount, "t3/notes/board")?.surface).toBe(
      "navigation.page",
    );
    // Served by a release the page does not belong to, or not served at all.
    expect(settingsPageSibling(served, page.mount, "t3/notes/old")).toBeNull();
    expect(settingsPageSibling(served, page.mount, "t3/notes/missing")).toBeNull();
  });
});
