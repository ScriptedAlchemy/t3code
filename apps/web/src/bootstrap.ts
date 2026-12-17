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
const grokRemote = import.meta.env.VITE_T3CODE_GROK_CLIENT_REMOTE?.trim();
const main = grokRemote
  ? import("./federation/grokClient")
      .then(({ initializeFederatedGrokClient }) => initializeFederatedGrokClient(grokRemote))
      .then(loadMain)
  : loadMain();

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = main
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
