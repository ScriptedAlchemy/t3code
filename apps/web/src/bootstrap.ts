import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

const grokRemote = import.meta.env.VITE_T3CODE_GROK_CLIENT_REMOTE?.trim();
const main = grokRemote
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
