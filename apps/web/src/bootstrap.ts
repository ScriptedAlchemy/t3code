import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

const grokRemote = import.meta.env.VITE_T3CODE_GROK_CLIENT_REMOTE?.trim();
const providerPlugins = import.meta.env.VITE_T3CODE_PROVIDER_PLUGINS?.trim();
const main = providerPlugins
  ? grokRemote
    ? Promise.reject(new Error("Configure provider plugins or the legacy Grok pilot, not both."))
    : import("./federation/providerClients")
        .then(({ initializeFederatedProviderClients }) =>
          initializeFederatedProviderClients(providerPlugins),
        )
        .then(() => import("./main"))
  : grokRemote
    ? import("./federation/grokClient")
        .then(({ initializeFederatedGrokClient }) => initializeFederatedGrokClient(grokRemote))
        .then(() => import("./main"))
    : import("./main");

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = main
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
