import type { PluginCatalog, PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { describe, expect, it } from "@rstest/core";
import { mSource } from "gt-i18n";

import {
  pluginActionInput,
  pluginActions,
  pluginCodeSearch,
  pluginConfirmation,
} from "./actions.ts";
import { agentToolAccess } from "./index.ts";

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
