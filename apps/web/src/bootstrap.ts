import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

const grokRemote = import.meta.env.VITE_T3CODE_GROK_CLIENT_REMOTE?.trim();
const providerPlugins = import.meta.env.VITE_T3CODE_PROVIDER_PLUGINS?.trim();
const uiPlugins = import.meta.env.VITE_T3CODE_UI_PLUGINS?.trim();
const featurePlugins = import.meta.env.VITE_T3CODE_FEATURE_PLUGINS?.trim();
const providers = providerPlugins
  ? grokRemote
    ? Promise.reject(new Error("Configure provider plugins or the legacy Grok pilot, not both."))
    : import("./federation/providerClients").then(({ initializeFederatedProviderClients }) =>
        initializeFederatedProviderClients(providerPlugins),
      )
  : grokRemote
    ? import("./federation/grokClient").then(({ initializeFederatedGrokClient }) =>
        initializeFederatedGrokClient(grokRemote),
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
  return import("./main");
});

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = main
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
