import { isSecretReference, type ExtensionSettingValue, type ProjectId } from "@t3tools/contracts";
import type { PluginSettingField, PluginSettingState } from "@t3tools/plugin-api/ui";
import { useUiCompositionValue } from "../../federation/uiComposition";

export function useSettingsPages() {
  return useUiCompositionValue((snapshot) => snapshot.settingsPages);
}

/** The host owns these keys, so a plugin cannot read or overwrite another plugin's values. */
export function extensionSettingKey(pageId: string, fieldId: string, projectId: ProjectId | null) {
  return JSON.stringify([pageId, fieldId, projectId]);
}

export function acceptsPluginSetting(
  field: PluginSettingField,
  value: unknown,
): value is ExtensionSettingValue {
  switch (field.kind) {
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "text":
      return typeof value === "string" && value.length <= 4096;
    case "secret-reference":
      return isSecretReference(value);
  }
}

/** A project value wins over the environment value, which wins over the declared default. */
export function resolvePluginSetting(
  pageId: string,
  field: PluginSettingField,
  projectId: ProjectId | null,
  saved: Readonly<Record<string, ExtensionSettingValue>>,
): PluginSettingState {
  for (const id of projectId ? [projectId, null] : [null]) {
    const source = id ? ("project" as const) : ("environment" as const);
    if (!field.scopes.includes(source)) continue;
    const value = saved[extensionSettingKey(pageId, field.id, id)];
    if (acceptsPluginSetting(field, value))
      return Object.freeze({
        value: typeof value === "object" ? Object.freeze({ ...value }) : value,
        source,
      });
  }
  return Object.freeze({ value: field.default, source: "default" as const });
}

export function pluginSettingsPagePath(page: { readonly id: string }) {
  return `/settings/extensions/${page.id}`;
}

export function pluginSettingsPageLink(page: { readonly id: string }) {
  return { to: "/settings/extensions/$" as const, params: { _splat: page.id } };
}
