import type {
  PluginCatalog,
  PluginCatalogEntry,
  PluginSettingsScalarField,
  PluginSettingsValue,
  ServerProviderPlugin,
} from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";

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

/** A plugin's version and where it came from. */
export function pluginOrigin(catalog: PluginCatalog, plugin: PluginCatalogEntry) {
  const source = plugin.installed?.source;
  return [
    plugin.installed?.releaseId ?? plugin.available?.releaseId,
    source?.type === "url"
      ? source.url
      : (catalog.registries.find(({ id }) => id === plugin.registryId)?.name ??
        (source?.type === "registry" ? source.name : undefined)),
  ].filter((part) => part !== undefined);
}

/** The row a details page shows: the installed one, else the official one, else the first. */
export function findCatalogPlugin(catalog: PluginCatalog, pluginId: string) {
  const rows = catalog.plugins.filter((plugin) => plugin.pluginId === pluginId);
  return (
    rows.find((plugin) => plugin.installed) ??
    rows.find((plugin) => isOfficialPlugin(catalog, plugin)) ??
    rows[0]
  );
}

/** A pasted `provider.json` adds that one plugin; any other address is read as a registry. */
export function isProviderReleaseUrl(url: string) {
  return URL.parse(url)?.pathname.endsWith("/provider.json") === true;
}

/** Whether saving would send a secret to another machine over plain HTTP. */
export function sendsSecretUnencrypted(
  fields: ReadonlyArray<PluginSettingsScalarField>,
  values: Readonly<Record<string, PluginSettingsValue | null>>,
) {
  if (!fields.some((field) => field.type === "secret" && values[field.key])) return false;
  return fields.some((field) => {
    const value = values[field.key];
    if (field.type !== "text" || typeof value !== "string") return false;
    const url = URL.parse(value.trim());
    return url?.protocol === "http:" && !isLoopbackHost(url.hostname);
  });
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
