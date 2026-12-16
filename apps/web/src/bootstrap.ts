import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

const providerPlugins = import.meta.env.VITE_T3CODE_PROVIDER_PLUGINS?.trim();
const uiPlugins = import.meta.env.VITE_T3CODE_UI_PLUGINS?.trim();
const featurePlugins = import.meta.env.VITE_T3CODE_FEATURE_PLUGINS?.trim();
const providers = providerPlugins
  ? import("./federation/providerClients").then(({ initializeFederatedProviderClients }) =>
      initializeFederatedProviderClients(providerPlugins),
    )
  : Promise.resolve();

// Keep the descriptor module out of startup unless the host opted in.
const head = typeof document === "undefined" ? undefined : document.head;
const descriptorHref =
  !uiPlugins && head?.querySelector<HTMLLinkElement>('link[rel~="t3-ui-plugins"]')?.href;
const registryHref = head?.querySelector<HTMLLinkElement>('link[rel~="t3-feature-plugins"]')?.href;

const main = providers.then(async () => {
  let ui: unknown = uiPlugins;
  let registry: unknown;
  if (descriptorHref || registryHref) {
    const { loadRuntimeUiPluginSelection, loadRuntimeFeatureRegistry } =
      await import("./federation/runtimeSelection");
    const page = window.location.href;
    [ui, registry] = await Promise.all([
      descriptorHref ? loadRuntimeUiPluginSelection(descriptorHref, page) : uiPlugins,
      registryHref ? loadRuntimeFeatureRegistry(registryHref, page) : undefined,
    ]);
  }
  if (featurePlugins || registry) {
    const { initializeFederatedFeaturePlugins } = await import("./federation/featurePlugins");
    await initializeFederatedFeaturePlugins(ui, featurePlugins, undefined, registry);
  } else if (uiPlugins || descriptorHref) {
    const { initializeFederatedUiPlugins } = await import("./federation/uiPlugins");
    await initializeFederatedUiPlugins(ui);
  }
  return import("./main");
});

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = main
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
