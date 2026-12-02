import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

const providerPlugins = import.meta.env.VITE_T3CODE_PROVIDER_PLUGINS?.trim();
const main = providerPlugins
  ? import("./federation/providerClients")
      .then(({ initializeFederatedProviderClients }) =>
        initializeFederatedProviderClients(providerPlugins),
      )
      .then(() => import("./main"))
  : import("./main");

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = main
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
