import { showBootError } from "./lib/bootError";
import { handleChunkLoadErrors } from "./lib/chunkReloadGuard";
import { startWebClient } from "./startWebClient";

handleChunkLoadErrors();

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

export const boot = startWebClient(() => import("./main"), showBootError);
