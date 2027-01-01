import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import type { ExtensionSettingValue } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";

import {
  extensionSettingKey,
  planSettingWrite,
  resolveSetting,
  settingStored,
  type SettingWrite,
} from "../pluginRuntime/settingsPageRules.ts";

export { extensionSettingKey };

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
) {
  return resolveSetting(pageId, field, projectId, saved, acceptsPluginSetting);
}

/**
 * The patch that saves one field a settings page declares, or null when the field, its scope or the
 * value is refused. Web and the mobile plugin runtime write through it, so both refuse alike.
 */
export function pluginSettingWrite(
  pageId: string,
  field: PluginSettingField | undefined,
  projectId: ProjectId | null,
  value: unknown,
) {
  return planSettingWrite(pageId, field, projectId, value, acceptsPluginSetting);
}

/** Whether the settings the server answered with hold exactly what the write asked for. */
export function pluginSettingStored(
  write: SettingWrite,
  saved: Readonly<Record<string, ExtensionSettingValue>>,
): boolean {
  return settingStored(write, saved);
}
