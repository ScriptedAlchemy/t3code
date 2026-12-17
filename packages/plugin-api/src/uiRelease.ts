import { validateFeatureServiceImplementations } from "./featureServices.ts";
import type { UiPlugin } from "./ui.ts";
import type { UiPluginRelease } from "./uiMetadata.ts";

export * from "./uiMetadata.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export function validateUiPluginIdentity(module: unknown, release: UiPluginRelease): UiPlugin {
  if (!isRecord(module) || !isRecord(module.uiPlugin))
    throw new Error("A UI remote must export uiPlugin.");
  const plugin = module.uiPlugin;
  assertUiPluginShape(plugin, release);
  if (plugin.providedServices !== undefined && !Array.isArray(plugin.providedServices))
    throw new Error(`UI remote '${release.pluginId}' has invalid provided services.`);
  const providedServices = validateFeatureServiceImplementations(
    plugin.providedServices,
    release.providedServices,
    "web",
  );
  assertUiPluginContributions(plugin, release);
  return { ...plugin, providedServices };
}

function assertUiPluginShape(
  plugin: Record<string, unknown>,
  release: UiPluginRelease,
): asserts plugin is Record<string, unknown> &
  Pick<UiPlugin, "pluginId" | "releaseId" | "hostApiVersion" | "target" | "activate"> & {
    readonly contributions: ReadonlyArray<unknown>;
  } {
  if (
    plugin.pluginId !== release.pluginId ||
    plugin.releaseId !== release.releaseId ||
    plugin.hostApiVersion !== release.hostApiVersion ||
    plugin.target !== "web"
  ) {
    throw new Error(`UI remote '${release.pluginId}' does not match its selected release.`);
  }
  if (
    !Array.isArray(plugin.contributions) ||
    plugin.contributions.length !== release.contributions.length ||
    (plugin.activate !== undefined && typeof plugin.activate !== "function")
  ) {
    throw new Error(`UI remote '${release.pluginId}' has invalid contributions or activation.`);
  }
}

function assertUiPluginContributions(
  plugin: { readonly contributions: ReadonlyArray<unknown> },
  release: UiPluginRelease,
): asserts plugin is Pick<UiPlugin, "contributions"> {
  const localIds = new Set<string>();
  for (const contribution of plugin.contributions) {
    if (
      !isRecord(contribution) ||
      typeof contribution.localId !== "string" ||
      localIds.has(contribution.localId)
    )
      throw new Error("A UI remote has invalid or duplicate contribution identities.");
    localIds.add(contribution.localId);
    const declared = release.contributions.find((entry) => entry.localId === contribution.localId);
    if (!declared || contribution.kind !== declared.kind)
      throw new Error("A UI remote has an undeclared contribution.");
    if ("surface" in declared && contribution.surface !== declared.surface)
      throw new Error("A UI remote changed its declared view surface.");
    if (declared.kind === "command") {
      if (
        typeof contribution.execute !== "function" ||
        (contribution.available !== undefined && typeof contribution.available !== "function")
      )
        throw new Error(
          "A UI command must export an execute function and optional availability function.",
        );
    } else if (declared.kind === "sidebar.collection") {
      if (typeof contribution.select !== "function")
        throw new Error(
          "A sidebar collection policy must export a synchronous selection function.",
        );
    } else if (declared.kind === "composer.context.codec") {
      if (
        !isRecord(contribution.codec) ||
        contribution.codec.schemaVersion !== declared.schemaVersion ||
        typeof contribution.codec.decode !== "function" ||
        typeof contribution.codec.prepare !== "function"
      )
        throw new Error("A UI remote has an incompatible context codec.");
    } else if (declared.kind === "search.source") {
      if (typeof contribution.search !== "function")
        throw new Error("A UI search source must export a search function.");
    } else if (declared.kind === "composer.intent.prepare") {
      if (typeof contribution.prepare !== "function")
        throw new Error("A UI remote has an invalid composer preparation implementation.");
    } else if (declared.kind === "composer.intent.validate") {
      if (typeof contribution.validate !== "function") {
        throw new Error("A UI remote has an invalid contribution implementation.");
      }
    } else if (
      declared.kind !== "browser.navigation.deny" &&
      typeof contribution.Component !== "function"
    ) {
      throw new Error(
        "A UI remote has an invalid contribution implementation: export a function or class component; wrap memo, lazy, or forwardRef in a function.",
      );
    }
  }
}
