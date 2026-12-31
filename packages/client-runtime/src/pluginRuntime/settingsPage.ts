import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import type { ExtensionSettingValue, ServerSettingsPatch } from "@t3tools/contracts/settings";

import { acceptsPluginSetting } from "../pluginCatalog/extensionSettings.ts";
import type { PluginRuntimeContribution } from "./contributions.ts";
import type { FeatureBridgeContext } from "./featureBridge.ts";
import type { PluginRuntimeHandlers } from "./host.ts";
import type { PluginSettingState, SettingsPageMount } from "./protocol.ts";
import {
  finishSettingsWrite,
  opensOwnPluginPage,
  settingsPageValues,
  startSettingsWrite,
  type SettingsWriteRefusal,
} from "./settingsPageRules.ts";

type SavedSettings = Readonly<Record<string, ExtensionSettingValue>>;

export type SettingsPageWriteResult =
  | { readonly ok: true; readonly setting: PluginSettingState }
  | SettingsWriteRefusal;

/** What a client mounts for one plugin settings page on an environment or one of its projects. */
export function settingsPageMount(input: {
  readonly contributionId: string;
  readonly environmentId: string;
  readonly projectId: ProjectId | null;
  readonly fields: ReadonlyArray<PluginSettingField>;
  readonly saved: SavedSettings;
  readonly writable: boolean;
  /** The page's own release, from `useFeatureBridge`. */
  readonly feature?: FeatureBridgeContext | undefined;
}): SettingsPageMount {
  const page = {
    surface: "settings.page" as const,
    contributionId: input.contributionId,
    scope: { environmentId: input.environmentId, projectId: input.projectId },
    fields: input.fields,
    writable: input.writable,
    ...(input.feature ? { feature: input.feature } : {}),
  };
  return { ...page, values: settingsPageValues(page, input.saved, acceptsPluginSetting) };
}

/** What each field of a mounted page now resolves to, sent after a save from any client. */
export function settingsPageRefresh(
  mount: SettingsPageMount,
  saved: SavedSettings,
): SettingsPageMount["values"] {
  return settingsPageValues(mount, saved, acceptsPluginSetting);
}

/**
 * The release a page's reads may reach: its own plugin's, as the server serves the page. Passed to
 * `useFeatureBridge` as the only admitted release, so the page reads nothing of another plugin's.
 */
export function settingsPageAdmitted(
  contributions: ReadonlyArray<PluginRuntimeContribution>,
  contributionId: string,
): ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }> {
  const self = contributions.find(
    (entry) => entry.surface === "settings.page" && entry.id === contributionId,
  );
  return self ? [{ pluginId: self.pluginId, releaseId: self.releaseId }] : [];
}

/**
 * Another page of the mounted page's own plugin and release, as the server now serves it: a
 * settings page or a navigation page. Null for anything else, as desktop refuses it.
 */
export function settingsPageSibling(
  contributions: ReadonlyArray<PluginRuntimeContribution>,
  mount: SettingsPageMount,
  pageId: string,
): PluginRuntimeContribution | null {
  if (!opensOwnPluginPage(mount.contributionId, pageId)) return null;
  const self = contributions.find(
    (entry) => entry.surface === "settings.page" && entry.id === mount.contributionId,
  );
  if (!self) return null;
  return (
    contributions.find(
      (entry) =>
        (entry.surface === "settings.page" || entry.surface === "navigation.page") &&
        entry.id === pageId &&
        entry.pluginId === self.pluginId &&
        entry.releaseId === self.releaseId,
    ) ?? null
  );
}

export interface SettingsPageHost {
  readonly mount: SettingsPageMount;
  /** Read per write, so a permission revoked while the page is open refuses the write. */
  readonly permitted: () => boolean;
  /** Saves the patch and returns the settings the server answered with, or null when it refused. */
  readonly persist: (
    patch: ServerSettingsPatch,
    signal: AbortSignal,
  ) => Promise<SavedSettings | null>;
  /** Opens another page of the plugin over this one; false when the client does not serve it. */
  readonly open: (pageId: string) => boolean | Promise<boolean>;
  /**
   * Whether this page is the screen shown. A page still answering while Back removes it, or while
   * a screen it opened covers it, must not push another: Back would seem to go forward.
   */
  readonly isShown?: () => boolean;
}

/**
 * The bridge handlers of a mounted settings page, shared by every mobile client. The bridge has
 * already checked the request against the mount; these check the live grant and the server's
 * answer. Reads come from `useFeatureBridge`, admitting only `settingsPageAdmitted`.
 */
export function settingsPageHandlers(host: SettingsPageHost): PluginRuntimeHandlers {
  const { mount } = host;
  const write = async (
    fieldId: string,
    value: ExtensionSettingValue | null,
    signal: AbortSignal,
  ): Promise<SettingsPageWriteResult> => {
    if (signal.aborted) return { ok: false, code: "cancelled" };
    const started = startSettingsWrite(
      mount,
      fieldId,
      value,
      host.permitted(),
      acceptsPluginSetting,
    );
    if (!started.ok) return started;
    const saved = await host.persist(started.write.patch, signal);
    if (signal.aborted) return { ok: false, code: "cancelled" };
    return finishSettingsWrite(mount, started, saved, acceptsPluginSetting);
  };
  return {
    "settings.set": ({ fieldId, value }, signal) => write(fieldId, value, signal),
    "settings.reset": ({ fieldId }, signal) => write(fieldId, null, signal),
    "page.open": async ({ pageId }, signal) =>
      !signal.aborted && host.isShown?.() !== false && (await host.open(pageId)) === true,
  };
}
