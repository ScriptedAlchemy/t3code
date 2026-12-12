import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  SecretProviderId,
  requiredScopesForServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import type { PluginSettingField } from "@t3tools/plugin-api/ui-release";
import { describe, expect, it } from "vite-plus/test";
import {
  acceptsPluginSetting,
  extensionSettingKey,
  resolvePluginSetting,
} from "./pluginPageSettings";

const field: PluginSettingField = {
  kind: "number",
  id: "history",
  label: "History",
  default: 10,
  scopes: ["environment", "project"],
};
const page = "example/tools/settings";
const env = extensionSettingKey(page, field.id, null);
const project = ProjectId.make("work");
const key = extensionSettingKey(page, field.id, project);

describe("extension settings", () => {
  it("inherits defaults and environment values and resets a project without losing concurrent edits", () => {
    let saved = DEFAULT_SERVER_SETTINGS;
    const read = () => resolvePluginSetting(page, field, project, saved.extensionSettings);
    expect(read()).toEqual({ value: 10, source: "default" });
    saved = applyServerSettingsPatch(saved, { extensionSettings: { [env]: 20 } });
    expect(read()).toEqual({ value: 20, source: "environment" });
    saved = applyServerSettingsPatch(saved, { extensionSettings: { [key]: 30 } });
    saved = applyServerSettingsPatch(saved, { extensionSettings: { [env]: 40 } });
    expect(read()).toEqual({ value: 30, source: "project" });
    saved = applyServerSettingsPatch(saved, { extensionSettings: { [key]: null } });
    expect(read()).toEqual({ value: 40, source: "environment" });
    expect(
      resolvePluginSetting("different/plugin/settings", field, project, saved.extensionSettings),
    ).toEqual({ value: 10, source: "default" });
  });

  it("honors supported scopes and ignores incompatible saved values", () => {
    expect(
      resolvePluginSetting(page, { ...field, scopes: ["project"] }, project, {
        [env]: 40,
        [key]: true,
      }),
    ).toEqual({ value: 10, source: "default" });
    expect(acceptsPluginSetting(field, Number.NaN)).toBe(false);
  });

  it("accepts references only for credential fields, with provider authorization on save", () => {
    const credential: PluginSettingField = {
      kind: "secret-reference",
      default: null,
      scopes: ["environment"],
      id: "token",
      label: "Access token",
    };
    const reference = { provider: SecretProviderId.make("vault"), reference: "service/token" };
    expect(acceptsPluginSetting(credential, reference)).toBe(true);
    expect(acceptsPluginSetting(credential, "raw-token")).toBe(false);
    expect(
      requiredScopesForServerSettingsPatch({ extensionSettings: { [env]: reference } }),
    ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
  });
});
