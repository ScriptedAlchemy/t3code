import type { PluginCatalog } from "@t3tools/contracts/pluginCatalog";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { msg } from "gt-i18n";

import type { SettingsSectionAction, SettingsSectionBody } from "../pluginRuntime/protocol.ts";

export type StartupPlugin = ServerFeaturePlugin & { readonly homepage?: string | undefined };

/**
 * The app plugins an environment selected that are not usable yet: starting, waiting, failed, or
 * turned down before they started. `isUnloaded` adds those ready on the server that this client
 * could only pick up by reloading. With `pluginId`, only that plugin, as its own page shows it.
 */
export function pluginsNeedingAttention(
  featurePlugins: ReadonlyArray<ServerFeaturePlugin> | undefined,
  catalog: PluginCatalog,
  isUnloaded: (plugin: ServerFeaturePlugin) => boolean,
  pluginId?: string,
): ReadonlyArray<StartupPlugin> {
  return (featurePlugins ?? []).flatMap((plugin) => {
    if (pluginId !== undefined && plugin.pluginId !== pluginId) return [];
    const entry = catalog.plugins.find(
      (item) => item.pluginId === plugin.pluginId && item.installed !== undefined,
    );
    // Without a startup status, the server turned an enabled plugin down before starting it.
    const refused =
      !plugin.available &&
      !catalog.restartRequired &&
      entry?.installed?.enabled === true &&
      entry.installed.unavailable === undefined;
    if (!plugin.startup && !refused && !(plugin.available && isUnloaded(plugin))) return [];
    return [entry ? { ...plugin, title: entry.title, homepage: entry.homepage } : plugin];
  });
}

/**
 * The plugins-startup section as a native client sends it for web's control to draw: what needs
 * attention, whether each has a website, and whether this connection may start plugins again. A
 * native client composes every release it shows when it opens a page, so none waits on a reload.
 */
export function pluginsStartupBody(input: {
  readonly featurePlugins: ReadonlyArray<ServerFeaturePlugin> | undefined;
  readonly catalog: PluginCatalog;
  readonly canRetry: boolean;
  readonly pluginId?: string | undefined;
}): Extract<SettingsSectionBody, { readonly _tag: "plugins-startup" }> {
  return {
    _tag: "plugins-startup",
    plugins: pluginsNeedingAttention(
      input.featurePlugins,
      input.catalog,
      () => false,
      input.pluginId,
    ).map((plugin) => ({
      pluginId: plugin.pluginId,
      releaseId: plugin.releaseId,
      title: plugin.title?.slice(0, 256) ?? null,
      available: plugin.available,
      startup: plugin.startup
        ? { status: plugin.startup.status, canRetry: plugin.startup.canRetry }
        : null,
      hasHomepage: pluginWebsite(plugin.homepage) !== null,
    })),
    canRetry: input.canRetry,
  };
}

/** A catalog homepage a client may open: http or https only. */
export function pluginWebsite(homepage: string | undefined): string | null {
  const url = homepage === undefined ? null : URL.parse(homepage);
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.href : null;
}

/**
 * The question a native client asks before doing what a plugin settings page asked about a plugin
 * that needs attention. The website question shows the address the client will open, which it read
 * from the catalog itself.
 */
export function pluginStartupQuestion(
  action: SettingsSectionAction,
  plugin: string,
  website: string | null,
) {
  switch (action._tag) {
    case "retryPlugin":
      return {
        title: msg`Start ${{ plugin }} again?`,
        message: msg("This environment tries to start the plugin again."),
        url: null,
        confirm: msg("Try again"),
      };
    case "openPluginWebsite":
      return website === null
        ? null
        : {
            title: msg`Open the website of ${{ plugin }}?`,
            message: website,
            confirm: msg("Open"),
          };
    default:
      return null;
  }
}
