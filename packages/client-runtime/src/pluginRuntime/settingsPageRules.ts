// settingsPage.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import type { ExtensionSettingValue } from "@t3tools/contracts/settings";

type Saved = Readonly<Record<string, ExtensionSettingValue>>;
/** Whether `value` is what `field` holds; the caller supplies the value check. */
export type AcceptsSetting = (
  field: PluginSettingField,
  value: unknown,
) => value is ExtensionSettingValue;

export interface SettingState {
  readonly value: ExtensionSettingValue | null;
  readonly source: "project" | "environment" | "default";
}

/** The host owns these keys, so a plugin cannot read or overwrite another plugin's values. */
export function extensionSettingKey(pageId: string, fieldId: string, projectId: string | null) {
  return JSON.stringify([pageId, fieldId, projectId]);
}

/** A project value wins over the environment value, which wins over the declared default. */
export function resolveSetting(
  pageId: string,
  field: PluginSettingField,
  projectId: string | null,
  saved: Saved,
  accepts: AcceptsSetting,
): SettingState {
  for (const id of projectId ? [projectId, null] : [null]) {
    const source = id ? ("project" as const) : ("environment" as const);
    if (!field.scopes.includes(source)) continue;
    const value = saved[extensionSettingKey(pageId, field.id, id)];
    if (accepts(field, value))
      return Object.freeze({
        value: typeof value === "object" ? Object.freeze({ ...value }) : value,
        source,
      });
  }
  return Object.freeze({ value: field.default, source: "default" as const });
}

/** The patch that saves one declared field in the page's own scope, or null when it is refused. */
export function planSettingWrite(
  pageId: string,
  field: PluginSettingField | undefined,
  projectId: string | null,
  value: unknown,
  accepts: AcceptsSetting,
) {
  if (!field || !field.scopes.includes(projectId ? "project" : "environment")) return null;
  let canonical: ExtensionSettingValue | null = null;
  if (value !== null) {
    if (!accepts(field, value)) return null;
    // Only the reference: a plugin cannot smuggle other keys into the saved value.
    canonical =
      typeof value === "object" ? { provider: value.provider, reference: value.reference } : value;
  }
  const key = extensionSettingKey(pageId, field.id, projectId);
  return { key, canonical, patch: { extensionSettings: { [key]: canonical } } } as const;
}
export type SettingWrite = NonNullable<ReturnType<typeof planSettingWrite>>;

/** Whether the settings the server answered with hold exactly what the write asked for. */
export function settingStored(write: SettingWrite, saved: Saved): boolean {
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

/** A mounted settings page: its own page, scope and declared fields. */
export interface SettingsPageOwner {
  readonly contributionId: string;
  readonly scope: { readonly projectId: string | null };
  readonly fields: ReadonlyArray<PluginSettingField>;
  /** Whether the connection could change settings when the page opened. */
  readonly writable: boolean;
}

/** What each declared field of a page now resolves to, for its mount and every later refresh. */
export function settingsPageValues(
  page: Pick<SettingsPageOwner, "contributionId" | "scope" | "fields">,
  saved: Saved,
  accepts: AcceptsSetting,
): Record<string, SettingState> {
  const values: Record<string, SettingState> = {};
  for (const field of page.fields)
    values[field.id] = resolveSetting(
      page.contributionId,
      field,
      page.scope.projectId,
      saved,
      accepts,
    );
  return values;
}

/** Whether a mounted page may ask to save a field: one it declares, while it was writable. */
export function settingsPageMayWrite(page: SettingsPageOwner, fieldId: string): boolean {
  return page.writable && page.fields.some((field) => field.id === fieldId);
}

/**
 * Whether a mounted page of `contributionId` may ask to open `pageId`: a page of its own plugin.
 * Plugin IDs hold slashes; local IDs never do. The client still checks that the page is served.
 */
export function opensOwnPluginPage(contributionId: string, pageId: string): boolean {
  const pluginId = contributionId.slice(0, contributionId.lastIndexOf("/"));
  return pageId.startsWith(`${pluginId}/`) && !pageId.slice(pluginId.length + 1).includes("/");
}

export type SettingsWriteRefusal = {
  readonly ok: false;
  readonly code: "invalid-input" | "forbidden" | "unavailable" | "cancelled";
};

/** The first step of a write, run with the grant as it is now: refused, or the patch to save. */
export function startSettingsWrite(
  page: Pick<SettingsPageOwner, "contributionId" | "scope" | "fields">,
  fieldId: string,
  value: ExtensionSettingValue | null,
  permitted: boolean,
  accepts: AcceptsSetting,
):
  | SettingsWriteRefusal
  | { readonly ok: true; readonly field: PluginSettingField; readonly write: SettingWrite } {
  const field = page.fields.find((entry) => entry.id === fieldId);
  const write = planSettingWrite(page.contributionId, field, page.scope.projectId, value, accepts);
  if (!field || !write) return { ok: false, code: "invalid-input" };
  if (!permitted) return { ok: false, code: "forbidden" };
  return { ok: true, field, write };
}

/** The page is told a value only once the server's answer holds it, and then what now applies. */
export function finishSettingsWrite(
  page: Pick<SettingsPageOwner, "contributionId" | "scope">,
  started: { readonly field: PluginSettingField; readonly write: SettingWrite },
  saved: Saved | null,
  accepts: AcceptsSetting,
): SettingsWriteRefusal | { readonly ok: true; readonly setting: SettingState } {
  if (saved === null || !settingStored(started.write, saved))
    return { ok: false, code: "unavailable" };
  return {
    ok: true,
    setting: resolveSetting(
      page.contributionId,
      started.field,
      page.scope.projectId,
      saved,
      accepts,
    ),
  };
}
