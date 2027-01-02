import { validateFeatureServiceImplementations } from "./featureServices.ts";
import type { UiPlugin } from "./ui.ts";
import type { BrowserUiPluginRelease } from "./uiMetadata.ts";

export * from "./uiMetadata.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Every declared view has an exported component, and every exported view is declared. */
function validateScreenViews(exported: unknown, declared: ReadonlyArray<string>): void {
  if (!isRecord(exported)) throw new Error("A UI remote has invalid screen views.");
  const localIds = Object.keys(exported);
  if (localIds.some((localId) => !declared.includes(localId)))
    throw new Error("A UI remote has an undeclared screen view.");
  for (const localId of declared) {
    const view = localIds.includes(localId) ? exported[localId] : undefined;
    if (!isRecord(view) || typeof view.Component !== "function")
      throw new Error(`A UI remote must export a component for its screen view '${localId}'.`);
  }
}

export function validateUiPluginIdentity(
  module: unknown,
  release: BrowserUiPluginRelease,
): UiPlugin {
  if (!isRecord(module) || !isRecord(module.uiPlugin))
    throw new Error("A UI remote must export uiPlugin.");
  const plugin = module.uiPlugin;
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
  const exported = plugin.providedServices;
  if (exported !== undefined && !Array.isArray(exported))
    throw new Error(`UI remote '${release.pluginId}' has invalid provided services.`);
  const providedServices = validateFeatureServiceImplementations(
    exported,
    release.providedServices,
    "web",
  );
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
    if (declared.kind === "composer.drafts") {
      const history = contribution.history;
      if (
        !isRecord(history) ||
        [
          "readDraftVersions",
          "saveDraftVersion",
          "removeDraftVersion",
          "markDraftsErased",
          "readErasedMarks",
          "visibleDraftVersions",
          "nextStep",
          "versionToOffer",
          "importDrafts",
          "beginSend",
          "sendingEnds",
          "recoverSend",
          "rewindCards",
          "rewindActions",
          "inStore",
        ].some((key) => typeof history[key] !== "function")
      ) {
        throw new Error("A draft history provider must implement all storage and lifecycle hooks.");
      }
      continue;
    }
    if (declared.kind === "composer.intent.validate") {
      if (typeof contribution.validate !== "function") {
        throw new Error("A UI remote has an invalid contribution implementation.");
      }
      continue;
    }
    if (declared.kind === "composer.intent.prepare") {
      if (typeof contribution.prepare !== "function") {
        throw new Error("A composer preparation must export a prepare function.");
      }
      continue;
    }
    if (declared.kind === "browser.navigation.deny") continue;
    if (declared.kind === "command") {
      if (
        typeof contribution.execute !== "function" ||
        (contribution.available !== undefined && typeof contribution.available !== "function")
      )
        throw new Error("A UI command must export an execute function.");
      continue;
    }
    if (declared.kind === "sidebar.collection") {
      if (typeof contribution.select !== "function")
        throw new Error("A sidebar collection must export a select function.");
      continue;
    }
    if (declared.kind === "search.source") {
      if (typeof contribution.search !== "function")
        throw new Error("A UI search source must export a search function.");
      continue;
    }
    if (declared.kind === "composer.context.codec") {
      const codec = contribution.codec;
      if (
        !isRecord(codec) ||
        codec.schemaVersion !== declared.schemaVersion ||
        typeof codec.decode !== "function" ||
        typeof codec.prepare !== "function"
      )
        throw new Error("A UI remote has an incompatible context codec.");
      continue;
    }
    if ("surface" in declared && contribution.surface !== declared.surface)
      throw new Error("A UI remote changed its declared view surface.");
    if (
      declared.kind === "workspace.panel" &&
      contribution.followActiveThread !== undefined &&
      contribution.followActiveThread !== true
    ) {
      throw new Error("A UI remote has an invalid contribution implementation.");
    }
    if (
      declared.kind === "navigation.page" &&
      contribution.retainAcrossProjects !== undefined &&
      contribution.retainAcrossProjects !== true
    ) {
      throw new Error("A UI remote has an invalid contribution implementation.");
    }
    if (typeof contribution.Component !== "function") {
      throw new Error(
        "A UI remote has an invalid contribution implementation: export a function or class component; wrap memo, lazy, or forwardRef in a function.",
      );
    }
  }
  validateScreenViews(plugin.views ?? {}, release.views ?? []);
  const validated = plugin as unknown as UiPlugin;
  return exported === undefined ? validated : { ...validated, providedServices };
}
