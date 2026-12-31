import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import type { ExtensionSettingValue, ServerSettingsPatch } from "@t3tools/contracts/settings";

import {
  pluginSettingStored,
  pluginSettingWrite,
  resolvePluginSetting,
} from "../pluginCatalog/extensionSettings.ts";
import type { PluginRuntimeHandlers } from "./host.ts";
import type { PluginSettingState, SettingsPageMount } from "./protocol.ts";

type SavedSettings = Readonly<Record<string, ExtensionSettingValue>>;

export type SettingsPageWriteResult =
  | { readonly ok: true; readonly setting: PluginSettingState }
  | {
      readonly ok: false;
      readonly code: "invalid-input" | "forbidden" | "unavailable" | "cancelled";
    };

/** What a client mounts for one plugin settings page on an environment or one of its projects. */
export function settingsPageMount(input: {
  readonly contributionId: string;
  readonly environmentId: string;
  readonly projectId: ProjectId | null;
  readonly fields: ReadonlyArray<PluginSettingField>;
  readonly saved: SavedSettings;
  readonly writable: boolean;
}): SettingsPageMount {
  const { contributionId, projectId, saved } = input;
  return {
    surface: "settings.page",
    contributionId,
    scope: { environmentId: input.environmentId, projectId },
    fields: input.fields,
    values: Object.fromEntries(
      input.fields.map((field) => [
        field.id,
        resolvePluginSetting(contributionId, field, projectId, saved),
      ]),
    ),
    writable: input.writable,
  };
}

export interface SettingsPageHost {
  readonly contributionId: string;
  readonly projectId: ProjectId | null;
  readonly fields: ReadonlyArray<PluginSettingField>;
  /** Read per write, so a permission revoked while the page is open refuses the write. */
  readonly permitted: (patch: ServerSettingsPatch) => boolean;
  /** Saves the patch and returns the settings the server answered with, or null when it refused. */
  readonly persist: (
    patch: ServerSettingsPatch,
    signal: AbortSignal,
  ) => Promise<SavedSettings | null>;
}

/**
 * The bridge handlers of a mounted settings page, shared by every mobile client. A write succeeds
 * only when the server's answer holds the value asked for; the page then shows what now applies,
 * which after a reset may be the environment's value or the default.
 */
export function settingsPageHandlers(host: SettingsPageHost): PluginRuntimeHandlers {
  const write = async (
    fieldId: string,
    value: ExtensionSettingValue | null,
    signal: AbortSignal,
  ): Promise<SettingsPageWriteResult> => {
    const field = host.fields.find((entry) => entry.id === fieldId);
    const planned = pluginSettingWrite(host.contributionId, field, host.projectId, value);
    if (!field || !planned) return { ok: false, code: "invalid-input" };
    if (signal.aborted) return { ok: false, code: "cancelled" };
    if (!host.permitted(planned.patch)) return { ok: false, code: "forbidden" };
    const saved = await host.persist(planned.patch, signal);
    if (signal.aborted) return { ok: false, code: "cancelled" };
    if (saved === null || !pluginSettingStored(planned, saved))
      return { ok: false, code: "unavailable" };
    return {
      ok: true,
      setting: resolvePluginSetting(host.contributionId, field, host.projectId, saved),
    };
  };
  return {
    "settings.set": ({ fieldId, value }, signal) => write(fieldId, value, signal),
    "settings.reset": ({ fieldId }, signal) => write(fieldId, null, signal),
  };
}
