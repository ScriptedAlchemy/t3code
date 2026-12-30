import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { PluginCatalog, PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@rstest/core";
import { mSource } from "gt-i18n";

import {
  pluginActionInput,
  pluginActions,
  pluginCodeSearch,
  pluginConfirmation,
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

describe("pluginActions", () => {
  it.each([
    ["an update", plugin, ["update", "disable", "uninstall"]],
    // Replaced files look like an update, but only web and desktop show what changed.
    ["replaced files", { ...plugin, update: "digest-changed" }, ["disable", "uninstall"]],
    ["a listing", { ...listed, update: "none" }, ["install"]],
    [
      "a release this host can't run",
      { ...listed, update: "none", available: { releaseId: "2", digest, problem: "No build" } },
      [],
    ],
  ] as const)("offers what fits %s", (_name, entry, expected) => {
    expect(pluginActions(catalog, entry)).toEqual(expected);
  });

  it("offers nothing while the plugins are set outside T3 Code", () => {
    const overridden = { provider: false, feature: true };
    expect(pluginActions({ ...catalog, overridden }, plugin)).toEqual([]);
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
