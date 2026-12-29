import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SecretUsePolicy from "../src/secrets/SecretUsePolicy.ts";

/** `true` as while a plugin asks for approval of each use, `false` as upstream ships. */
export const layerSecretUse = (eachUse: boolean) =>
  Layer.succeed(SecretUsePolicy.SecretUsePolicy, {
    eachUse: () => eachUse,
    confirmed: () => eachUse,
    pluginDown: () => false,
    follow: () => Effect.void,
  });
