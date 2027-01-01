import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type {
  PluginCatalog,
  PluginCatalogEntry,
  PluginChangeInput,
  PluginChangeResult,
  PluginRegistryStatus,
} from "@t3tools/contracts/pluginCatalog";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@rstest/core";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";

import {
  callbackPluginDialogs,
  type CallbackDialogs,
  type PluginAction,
  pluginActionInput,
  pluginActions,
  pluginChanges,
  pluginCodeSearch,
  pluginConfirmation,
  pluginController,
} from "./actions.ts";
import { agentToolAccess } from "./index.ts";
import { pluginHostSetting } from "./screens.ts";

const digest = "a".repeat(64);
const catalog: PluginCatalog = {
  registries: [],
  plugins: [],
  restartRequired: false,
  canRollback: { provider: false, feature: false },
  overridden: { provider: false, feature: false },
};
const plugin: PluginCatalogEntry = {
  pluginId: "example/plugin",
  kind: "feature",
  title: "Example",
  description: "",
  registryId: "example",
  installed: { releaseId: "1", digest, enabled: true },
  available: { releaseId: "2", digest: "b".repeat(64) },
  update: "available",
  usedBy: [],
  hasSettings: false,
};
const { installed: _installed, ...listed } = plugin;

it("keeps command access visible when an agent tool extends a native tool", () => {
  const tool = { name: "set_limit", title: "Change limit", access: "command" } as const;
  expect(agentToolAccess({ ...tool, native: true }, mSource)).toBe(
    "Command · Extends a native tool",
  );
  expect(agentToolAccess({ name: "get_limit", title: "Get limit", access: "read" }, mSource)).toBe(
    "Read only",
  );
});

it("requires a running host capability and keeps consent revocable until restart", () => {
  const environment: ExecutionEnvironmentDescriptor = {
    environmentId: EnvironmentId.make("remote"),
    label: "Remote",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1",
    capabilities: {
      repositoryIdentity: true,
      externalHistory: 1,
      modelEvaluations: true,
      skillsLibrary: true,
    },
  };
  const active = {
    pluginId: "t3/external-history",
    releaseId: "1",
    hostApiVersion: "1",
    available: true,
    generation: "running",
    operations: [],
  };
  const config = { environment, featurePlugins: [active], settings: DEFAULT_SERVER_SETTINGS };
  const history = { ...plugin, pluginId: active.pluginId };
  for (const [pluginId, setting] of [
    [active.pluginId, "externalHistory"],
    ["t3/model-evaluations", "modelEvaluations"],
    ["t3/skills-library", "skillsLibrary"],
    ["t3/peekaboo", null],
    [plugin.pluginId, null],
  ] as const) {
    const entry = { ...plugin, pluginId };
    const running = { ...config, featurePlugins: [{ ...active, pluginId }] };
    expect(pluginHostSetting(running, entry)).toBe(setting);
    if (setting) {
      const { [setting]: _, ...capabilities } = environment.capabilities;
      const missing = { ...environment, capabilities };
      expect(pluginHostSetting({ ...running, environment: missing }, entry)).toBeNull();
    }
  }
  expect(pluginHostSetting(config, { ...listed, pluginId: active.pluginId })).toBeNull();
  expect(pluginHostSetting(config, { ...history, kind: "provider" })).toBeNull();
  expect(pluginHostSetting({ ...config, featurePlugins: [] }, history)).toBeNull();
  expect(
    pluginHostSetting({ ...config, featurePlugins: [{ ...active, available: false }] }, history),
  ).toBeNull();
  const settings = { ...config.settings, externalHistory: { enabled: true } };
  for (const installed of [
    { releaseId: "2", enabled: true },
    { releaseId: "1", enabled: false },
  ]) {
    const pending = { ...history, installed };
    expect(pluginHostSetting(config, pending)).toBeNull();
    expect(pluginHostSetting({ ...config, settings }, pending)).toBe("externalHistory");
  }
});

const accountRequest = { source: "example", origin: "registry", accounts: ["Work"] } as const;
const problem = { releaseId: "2", digest: "b".repeat(64), problem: "No build" };
const { registryId: _registryId, ...byHand } = plugin;
const cases: ReadonlyArray<[string, PluginCatalogEntry, ReadonlyArray<PluginAction>]> = [
  ["an update", plugin, ["update", "disable", "uninstall"]],
  [
    "replaced files",
    { ...plugin, update: "digest-changed" },
    ["replaceFiles", "disable", "uninstall"],
  ],
  [
    "a disabled plugin",
    { ...plugin, update: "none", installed: { releaseId: "1", digest, enabled: false } },
    ["enable", "uninstall"],
  ],
  ["files installed by hand", { ...byHand, update: "none" }, ["disable", "uninstall"]],
  [
    "a newer release this host can't run",
    { ...plugin, update: "none", available: problem },
    ["disable", "uninstall"],
  ],
  [
    "a new source wanting accounts",
    { ...plugin, update: "none", accountRequest },
    ["disable", "uninstall", "allowAccounts"],
  ],
  ["a listing", { ...listed, update: "none" }, ["install"]],
  ["a release this host can't run", { ...listed, update: "none", available: problem }, []],
];

/** A client that answers every question with `answers`, in order, and records what it sent. */
function client(
  answers: ReadonlyArray<boolean> = [],
  respond: (input: PluginChangeInput) => PluginChangeResult | Error = () => catalog,
  entered?: string,
) {
  const queue = [...answers];
  const sent: PluginChangeInput[] = [];
  const asked: string[] = [];
  const alerts: string[] = [];
  let pending: string | null = null;
  const controller = pluginController<Error>({
    environment: "Mac",
    m: mSource,
    confirm: async ({ title, message }) => {
      asked.push(`${title}\n${message}`);
      return queue.shift() ?? true;
    },
    prompt: async () => entered,
    alert: (title, message) => alerts.push(`${title}: ${message}`),
    change: async (input) => {
      sent.push(input);
      const result = respond(input);
      return result instanceof Error
        ? AsyncResult.failure(Cause.fail(result))
        : AsyncResult.success(result);
    },
    refresh: async () => AsyncResult.success(catalog),
    reload: () => {},
    getPending: () => pending,
    setPending: (key) => {
      pending = key;
    },
  });
  return {
    controller,
    sent,
    asked,
    alerts,
    hold: (key: string | null) => {
      pending = key;
    },
  };
}

describe("plugin changes", () => {
  it.each(cases)("offers every client the same changes for %s", (_name, entry, expected) => {
    expect(pluginActions(catalog, entry)).toEqual(expected);
    expect(pluginChanges(entry)).toEqual(expected);
  });

  const confirmed: ReadonlyArray<PluginAction> = ["install", "replaceFiles", "uninstall"];
  it.each(cases)("runs each change %s offers behind its question", async (_name, entry) => {
    for (const action of pluginActions(catalog, entry)) {
      const declined = client([false]);
      expect(await declined.controller.perform(action, catalog, entry)).toBe(
        !confirmed.includes(action),
      );
      expect(declined.asked.length).toBe(confirmed.includes(action) ? 1 : 0);
      const accepted = client([true]);
      expect(await accepted.controller.perform(action, catalog, entry)).toBe(true);
      expect(accepted.sent).toEqual([
        action === "install" || action === "update" || action === "replaceFiles"
          ? { action: "install", registryId: "example", pluginId: entry.pluginId }
          : action === "allowAccounts"
            ? { action, pluginId: entry.pluginId, source: "example" }
            : { action, pluginId: entry.pluginId },
      ]);
    }
  });

  it("chooses or clears only the plugin's own composer parts, and chooses none while it is off", async () => {
    const parts = {
      ...plugin,
      composerEditors: [{ id: `${plugin.pluginId}/editor`, selected: false }],
      composerFooters: [{ id: `${plugin.pluginId}/footer`, selected: true }],
    } as PluginCatalogEntry;
    const on = client();
    expect(
      await on.controller.setComposerPart(parts, "editor", `${plugin.pluginId}/editor`, true),
    ).toBe(true);
    expect(
      await on.controller.setComposerPart(parts, "footer", `${plugin.pluginId}/footer`, false),
    ).toBe(true);
    // Another plugin's part, or a part named as the wrong kind, is never sent.
    expect(await on.controller.setComposerPart(parts, "editor", "other/editor", true)).toBe(false);
    expect(
      await on.controller.setComposerPart(parts, "footer", `${plugin.pluginId}/editor`, true),
    ).toBe(false);
    expect(on.sent).toEqual([
      { action: "setComposerEditor", id: `${plugin.pluginId}/editor` },
      { action: "setComposerFooter", id: null },
    ]);
    const off = client();
    const disabled = { ...parts, installed: { ...parts.installed!, enabled: false } };
    expect(
      await off.controller.setComposerPart(disabled, "editor", `${plugin.pluginId}/editor`, true),
    ).toBe(false);
    expect(
      await off.controller.setComposerPart(disabled, "footer", `${plugin.pluginId}/footer`, false),
    ).toBe(true);
    const busy = client();
    busy.hold("other");
    expect(
      await busy.controller.setComposerPart(parts, "editor", `${plugin.pluginId}/editor`, true),
    ).toBe(false);
    expect([...off.sent, ...busy.sent]).toEqual([{ action: "setComposerFooter", id: null }]);
  });

  it("explains replaced files before fetching them again", async () => {
    const { controller, asked } = client([true]);
    await controller.perform("replaceFiles", catalog, { ...plugin, update: "digest-changed" });
    expect(asked[0]).toContain("changed the files of a version you already installed");
  });

  it("refuses what the catalog does not offer, an override, and a second change in flight", async () => {
    const overridden = { ...catalog, overridden: { provider: false, feature: true } };
    const refused: Array<[PluginAction, PluginCatalog, PluginCatalogEntry]> = [
      ["allowAccounts", catalog, plugin],
      ["replaceFiles", catalog, plugin],
      ["install", catalog, plugin],
      ["uninstall", overridden, plugin],
    ];
    for (const [action, at, entry] of refused) {
      const { controller, sent, asked } = client();
      expect(await controller.perform(action, at, entry)).toBe(false);
      expect([sent, asked]).toEqual([[], []]);
    }
    const busy = client();
    busy.hold("refresh");
    expect(await busy.controller.perform("disable", catalog, plugin)).toBe(false);
    expect(busy.sent).toEqual([]);
  });

  it("rolls back only the revision it showed, after asking", async () => {
    const used = {
      ...plugin,
      usedBy: [
        { instanceId: "work" as PluginCatalogEntry["usedBy"][number]["instanceId"], name: "Work" },
      ],
    };
    const before = { ...catalog, plugins: [used], canRollback: { provider: false, feature: true } };
    const preview: PluginChangeResult = {
      ...before,
      rollback: {
        revision: "r1",
        plugins: [{ pluginId: plugin.pluginId, releaseId: "0", enabled: false }],
      },
    };
    for (const answer of [false, true]) {
      const { controller, sent, asked } = client([answer], () => preview);
      expect(await controller.rollback(before, "feature")).toBe(answer);
      expect(asked[0]).toContain("Example: 1 · Enabled → 0 · Disabled");
      expect(asked[0]).toContain("Work");
      expect(sent).toEqual([
        { action: "previewRollback", kind: "feature" },
        ...(answer ? [{ action: "rollback", kind: "feature", revision: "r1" }] : []),
      ]);
    }
    expect(await client().controller.rollback(catalog, "feature")).toBe(false);
  });

  const registryUrl = "https://example.com/registry.json";
  const providerUrl = "https://example.com/provider.json";
  const previewed = (input: PluginChangeInput): PluginChangeResult =>
    input.action === "previewRegistry"
      ? {
          ...catalog,
          preview: {
            name: "Example",
            url: registryUrl,
            plugins: [{ ...listed, title: "Tool", available: problem }],
          },
        }
      : catalog;

  it("adds a source only after showing what it lists", async () => {
    for (const answer of [false, true]) {
      const { controller, sent, asked } = client([answer], previewed, registryUrl);
      expect(await controller.addSource(catalog)).toBe(answer);
      expect(asked[0]).toContain("T3 Code does not review plugins from this source.");
      expect(asked[0]).toContain("Tool");
      expect(sent).toEqual([
        { action: "previewRegistry", url: registryUrl },
        ...(answer ? [{ action: "addRegistry", url: registryUrl }] : []),
      ]);
    }
  });

  it("installs one plugin by address only after its warning, and never while providers are set outside", async () => {
    const direct = client([true], previewed, providerUrl);
    expect(await direct.controller.addSource(catalog)).toBe(true);
    expect(direct.asked[0]).toContain("T3 Code does not review this plugin.");
    expect(direct.sent).toEqual([{ action: "addUrl", url: providerUrl }]);

    const notRegistry = (input: PluginChangeInput) =>
      input.action === "previewRegistry" ? new Error("Not a registry") : catalog;
    const fallback = client([true, true], notRegistry, registryUrl);
    expect(await fallback.controller.addSource(catalog)).toBe(true);
    expect(fallback.sent.at(-1)).toEqual({ action: "addUrl", url: registryUrl });

    const locked = { ...catalog, overridden: { provider: true, feature: false } };
    for (const [url, respond] of [
      [providerUrl, previewed],
      [registryUrl, notRegistry],
    ] as const) {
      const { controller, sent, asked, alerts } = client([true], respond, url);
      expect(await controller.addSource(locked)).toBe(false);
      expect(sent.some(({ action }) => action === "addUrl")).toBe(false);
      expect(asked).toEqual([]);
      expect(alerts).toHaveLength(1);
    }
  });

  it("removes and switches only the sources T3 Code may change", async () => {
    const source: PluginRegistryStatus = {
      id: "example",
      name: "Example",
      url: registryUrl,
      official: false,
      enabled: true,
      readOnly: false,
    };
    const withPlugin = { ...catalog, registries: [source], plugins: [plugin] };
    for (const answer of [false, true]) {
      const { controller, sent, asked } = client([answer]);
      expect(await controller.removeSource(withPlugin, source)).toBe(answer);
      expect(asked[0]).toContain("they stop getting updates");
      expect(sent).toEqual(answer ? [{ action: "removeRegistry", id: "example" }] : []);
    }
    const { controller, sent } = client();
    expect(await controller.setSourceEnabled(source, false)).toBe(true);
    expect(await controller.removeSource(withPlugin, { ...source, official: true })).toBe(false);
    expect(await controller.setSourceEnabled({ ...source, readOnly: true }, false)).toBe(false);
    expect(sent).toEqual([{ action: "setRegistryEnabled", id: "example", enabled: false }]);
  });
});

describe("callback dialogs", () => {
  type Confirm = Parameters<CallbackDialogs["confirm"]>[0];
  type Prompt = Parameters<CallbackDialogs["prompt"]>[0];
  /** apps/mobile's Dialog, holding each open question for the test to answer. */
  function dialogs() {
    const open = { confirms: [] as Confirm[], prompts: [] as Prompt[] };
    let shown = Promise.withResolvers<void>();
    /** Resolves when the next question opens. */
    const asked = () => shown.promise;
    const show = (questions: unknown[], request: unknown) => {
      questions.push(request);
      shown.resolve();
      shown = Promise.withResolvers<void>();
    };
    const sent: PluginChangeInput[] = [];
    let pending: string | null = null;
    const controller = pluginController<never>({
      ...callbackPluginDialogs({
        confirm: (request) => show(open.confirms, request),
        prompt: (request) => show(open.prompts, request),
        alert: () => {},
      }),
      environment: "Mac",
      m: mSource,
      change: async (input) => {
        sent.push(input);
        return AsyncResult.success(catalog);
      },
      refresh: async () => AsyncResult.success(catalog),
      reload: () => {},
      getPending: () => pending,
      setPending: (key) => {
        pending = key;
      },
    });
    return { open, sent, controller, asked };
  }

  it("cancels a dismissed question once and sends nothing, whatever arrives after", async () => {
    const { open, sent, controller, asked } = dialogs();
    let question = asked();
    const uninstall = controller.perform("uninstall", catalog, plugin);
    await question;
    const [first] = open.confirms;
    expect(first?.title).toBe("Uninstall Example?");
    // Android's Back press, then a tap rendered before the dialog closed, then Back again.
    first!.onCancel();
    first!.onConfirm();
    first!.onCancel();
    expect(await uninstall).toBe(false);
    expect(sent).toEqual([]);

    // The settled question holds nothing back: the next change still asks and runs.
    question = asked();
    const again = controller.perform("uninstall", catalog, plugin);
    await question;
    open.confirms[1]!.onConfirm();
    open.confirms[1]!.onCancel();
    expect(await again).toBe(true);
    expect(sent).toEqual([{ action: "uninstall", pluginId: plugin.pluginId }]);
  });

  it("adds no source when the address prompt is dismissed", async () => {
    const { open, sent, controller, asked } = dialogs();
    const question = asked();
    const adding = controller.addSource(catalog);
    await question;
    open.prompts[0]!.onCancel();
    open.prompts[0]!.onConfirm("https://example.com/provider.json");
    expect(await adding).toBe(false);
    expect([sent, open.confirms]).toEqual([[], []]);
  });
});

it("can clear a disabled code provider without enabling it or bypassing an override", () => {
  const entry = (selected: boolean, overridden = false) => ({
    ...plugin,
    installed: { releaseId: "1", digest, enabled: false },
    intelligence: [{ capability: "code" as const, selected, overridden }],
  });
  expect(pluginCodeSearch(catalog, plugin)).toBeNull();
  expect(pluginCodeSearch(catalog, entry(false))?.disabled).toBe(true);
  expect(pluginCodeSearch(catalog, entry(true))?.disabled).toBe(false);
  expect(pluginCodeSearch(catalog, entry(true, true))?.disabled).toBe(true);
  for (const selected of [true, false]) {
    expect(pluginActionInput(selected ? "selectCodeSearch" : "clearCodeSearch", plugin)).toEqual({
      action: "setIntelligencePlugin",
      pluginId: plugin.pluginId,
      capability: "code",
      selected,
    });
  }
});

it("updates from the listing's own registry", () => {
  expect(pluginActionInput("update", plugin)).toEqual({
    action: "install",
    registryId: "example",
    pluginId: "example/plugin",
  });
});

it("asks before disabling only when accounts depend on the plugin", () => {
  expect(pluginConfirmation("disable", catalog, plugin, "Mac")).toBeNull();
  const used = {
    ...plugin,
    usedBy: [
      { instanceId: "work" as PluginCatalogEntry["usedBy"][number]["instanceId"], name: "Work" },
    ],
  };
  expect(pluginConfirmation("disable", catalog, used, "Mac")?.lines).toContain("Work");
});
