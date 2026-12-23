import type { PluginCatalog, PluginCatalogEntry, ServerProviderPlugin } from "@t3tools/contracts";
import { parseUrl } from "@t3tools/shared/url";

import { normalizeSearchText } from "~/lib/utils";

/** T3 Code itself keeps the access its user gave this plugin on a Mac. */
export const PEEKABOO_PLUGIN_ID = "t3/peekaboo";

function matches(plugin: PluginCatalogEntry, query: string) {
  const text = normalizeSearchText(
    [plugin.title, plugin.description, plugin.publisher ?? "", plugin.pluginId].join(" "),
  );
  return normalizeSearchText(query)
    .split(" ")
    .every((token) => text.includes(token));
}

export function isOfficialPlugin(catalog: PluginCatalog, plugin: PluginCatalogEntry) {
  return catalog.registries.some(({ id, official }) => official && id === plugin.registryId);
}

/** The two lists on the Plugins page. A plugin that is installed is not offered again. */
export function pluginLists(catalog: PluginCatalog, query: string) {
  const byTitle = (left: PluginCatalogEntry, right: PluginCatalogEntry) =>
    left.title.localeCompare(right.title);
  const installed = catalog.plugins.filter((plugin) => plugin.installed).toSorted(byTitle);
  const installedIds = new Set(installed.map(({ pluginId }) => pluginId));
  const available = catalog.plugins
    .filter((plugin) => plugin.available && !installedIds.has(plugin.pluginId))
    .toSorted(
      (left, right) =>
        Number(isOfficialPlugin(catalog, right)) - Number(isOfficialPlugin(catalog, left)) ||
        byTitle(left, right),
    );
  return {
    installed: installed.filter((plugin) => matches(plugin, query)),
    available: available.filter((plugin) => matches(plugin, query)),
  };
}

/** A registry can choose any name, including the name of the official source. */
export function pluginSource(catalog: PluginCatalog | null, plugin: PluginCatalogEntry) {
  const source = plugin.installed?.source;
  if (source?.type === "url") return source.url;
  const registry = catalog?.registries.find(({ id }) => id === plugin.registryId);
  if (registry) return registry.official || !registry.url ? registry.name : registry.url;
  return source?.type === "registry" ? source.url || source.name : undefined;
}

/** Installed from local files, or from a source that is gone or turned off. */
export function getsNoUpdates(plugin: PluginCatalogEntry) {
  const source = plugin.installed?.source;
  return source?.type === "local" || (source?.type === "registry" && source.detached === true);
}

/** A plugin's version and where it came from. */
export function pluginOrigin(catalog: PluginCatalog, plugin: PluginCatalogEntry) {
  return [
    plugin.update === "available" && plugin.installed && plugin.available
      ? [plugin.installed.releaseId, plugin.available.releaseId].join(" → ")
      : (plugin.installed?.releaseId ?? plugin.available?.releaseId),
    pluginSource(catalog, plugin),
  ].filter((part) => part !== undefined);
}

/**
 * The row a details page shows: the installed one, else the listing the address names. Only an
 * address without a source may fall back to the official listing or the first one.
 */
export function findCatalogPlugin(catalog: PluginCatalog, pluginId: string, source?: string) {
  const rows = catalog.plugins.filter((plugin) => plugin.pluginId === pluginId);
  const installed = rows.find((plugin) => plugin.installed);
  if (installed || source === undefined) return installed ?? listedByDefault(catalog, rows);
  return rows.find((plugin) => plugin.registryId === source);
}

function listedByDefault(catalog: PluginCatalog, rows: ReadonlyArray<PluginCatalogEntry>) {
  return rows.find((plugin) => isOfficialPlugin(catalog, plugin)) ?? rows[0];
}

/** Keep the direction of registry text from changing the source or warning beside it. */
export function pluginDisplayText(text: string) {
  return text.replace(/[\p{Bidi_Control}\p{Cc}]/gu, " ");
}

export function pluginHomepage(homepage: string | undefined) {
  const url = homepage && parseUrl(homepage);
  return url && url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
}

/** An address that names one plugin. Any other is read as a registry first. */
export function isProviderReleaseUrl(url: string) {
  return parseUrl(url)?.pathname.endsWith("/provider.json") === true;
}

/** Why this app and the environment can't use a provider plugin together, when their releases differ. */
export function pluginReleaseMismatch(
  pluginId: string,
  server: ReadonlyArray<ServerProviderPlugin> | undefined,
  client: ReadonlyArray<ServerProviderPlugin>,
) {
  const remote = server?.find((plugin) => plugin.pluginId === pluginId && plugin.available);
  if (!remote) return null;
  const local = client.find((plugin) => plugin.pluginId === pluginId && plugin.available);
  if (local?.releaseId === remote.releaseId && local.hostApiVersion === remote.hostApiVersion)
    return null;
  return { serverRelease: remote.releaseId, appRelease: local?.releaseId ?? null };
}
