import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import type { ExtensionSettingValue } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";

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
) {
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
  if (!field || !field.scopes.includes(projectId ? "project" : "environment")) return null;
  let canonical: ExtensionSettingValue | null = null;
  if (value !== null) {
    if (!acceptsPluginSetting(field, value)) return null;
    // Only the reference: a plugin cannot smuggle other keys into the saved value.
    canonical =
      typeof value === "object" ? { provider: value.provider, reference: value.reference } : value;
  }
  const key = extensionSettingKey(pageId, field.id, projectId);
  return { key, canonical, patch: { extensionSettings: { [key]: canonical } } } as const;
}

/** Whether the settings the server answered with hold exactly what the write asked for. */
export function pluginSettingStored(
  write: NonNullable<ReturnType<typeof pluginSettingWrite>>,
  saved: Readonly<Record<string, ExtensionSettingValue>>,
): boolean {
  const stored = saved[write.key];
  const { canonical } = write;
  if (canonical === null) return stored === undefined;
  if (typeof canonical !== "object") return stored === canonical;
  return (
    typeof stored === "object" &&
    stored.provider === canonical.provider &&
    stored.reference === canonical.reference
  );
}
