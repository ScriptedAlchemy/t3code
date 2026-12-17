import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

const loadMain = () => import(/* webpackChunkName: "app-main" */ "./main");
const providerPlugins = import.meta.env.VITE_T3CODE_PROVIDER_PLUGINS?.trim();
const uiPlugins = import.meta.env.VITE_T3CODE_UI_PLUGINS?.trim();
const featurePlugins = import.meta.env.VITE_T3CODE_FEATURE_PLUGINS?.trim();
const providers = providerPlugins
  ? import("./federation/providerClients").then(({ initializeFederatedProviderClients }) =>
      initializeFederatedProviderClients(providerPlugins),
    )
  : Promise.resolve();

const main = providers.then(async () => {
  if (featurePlugins) {
    const { initializeFederatedFeaturePlugins } = await import("./federation/featurePlugins");
    await initializeFederatedFeaturePlugins(uiPlugins, featurePlugins);
  } else if (uiPlugins) {
    const { initializeFederatedUiPlugins } = await import("./federation/uiPlugins");
    await initializeFederatedUiPlugins(uiPlugins);
  }
  return loadMain();
});

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = main
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
