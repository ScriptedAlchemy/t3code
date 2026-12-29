import type { PluginCatalog, PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import type { ServerProviderPlugin } from "@t3tools/contracts/server";
import { visibleText } from "@t3tools/shared/displayText";
import { normalizeSearchText } from "@t3tools/shared/searchRanking";
import { parseUrl } from "@t3tools/shared/url";
import { msg, type M } from "gt-i18n";

/** T3 Code itself keeps the access its user gave this plugin on a Mac. */
export const PEEKABOO_PLUGIN_ID = "t3/peekaboo";
export const SKILLS_LIBRARY_PLUGIN_ID = "t3/skills-library";

export const declaredAgentTools = msg("Declared agent tools");

export function agentToolAccess(tool: NonNullable<PluginCatalogEntry["agentTools"]>[number], m: M) {
  const access = tool.access === "read" ? m(msg("Read only")) : m(msg("Command"));
  return tool.native ? `${access} · ${m(msg("Extends a native tool"))}` : access;
}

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
  const installed = catalog.plugins.filter((plugin) => plugin.installed).sort(byTitle);
  const installedIds = new Set(installed.map(({ pluginId }) => pluginId));
  const available = catalog.plugins
    .filter((plugin) => plugin.available && !installedIds.has(plugin.pluginId))
    .sort(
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

/** What the phone apps list beside a plugin's icon, one fact to a line. */
export const pluginFacts = (
  catalog: PluginCatalog,
  plugin: PluginCatalogEntry,
  environment: string,
) => {
  const [release, source] = pluginOrigin(catalog, plugin);
  return [release, [source, environment].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
};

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

/** Registry text must not hide anything, nor change the source or warning beside it. */
export const pluginDisplayText = visibleText;

/**
 * The catalog as a client shows it. The server sends an unnamed account's ID, so `nameOf` gives the
 * name the rest of the app uses.
 */
export function displayPluginCatalog(
  catalog: PluginCatalog,
  nameOf: (instanceId: string, name: string) => string,
): PluginCatalog {
  return {
    ...catalog,
    registries: catalog.registries.map((registry) => ({
      ...registry,
      name: pluginDisplayText(registry.name),
    })),
    plugins: catalog.plugins.map((plugin) => ({
      ...plugin,
      title: pluginDisplayText(plugin.title),
      description: pluginDisplayText(plugin.description),
      ...(plugin.publisher && { publisher: pluginDisplayText(plugin.publisher) }),
      usedBy: plugin.usedBy.map(({ instanceId, name }) => ({
        instanceId,
        name: nameOf(instanceId, name),
      })),
      ...(plugin.accountRequest && {
        accountRequest: {
          ...plugin.accountRequest,
          ...(plugin.accountRequest.publisher && {
            publisher: pluginDisplayText(plugin.accountRequest.publisher),
          }),
          ...(plugin.accountRequest.registry && {
            registry: pluginDisplayText(plugin.accountRequest.registry),
          }),
          accounts: plugin.accountRequest.accounts.map((name) =>
            pluginDisplayText(nameOf(name, name)),
          ),
          ...(plugin.accountRequest.previous && {
            previous: {
              ...plugin.accountRequest.previous,
              ...(plugin.accountRequest.previous.publisher && {
                publisher: pluginDisplayText(plugin.accountRequest.previous.publisher),
              }),
            },
          }),
        },
      }),
    })),
  };
}

/** Plugins whose code this window still runs although its server does not offer them any more. */
export function leftoverPlugins(
  server: ReadonlyArray<ServerProviderPlugin> | null,
  client: ReadonlyArray<ServerProviderPlugin>,
) {
  return server === null
    ? []
    : client.filter(
        (local) =>
          local.available &&
          !server.some((remote) => remote.pluginId === local.pluginId && remote.available),
      );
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
