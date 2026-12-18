import * as NodeURL from "node:url";

import { makeFeatureProducerShares } from "@t3tools/plugin-api/feature-sharing";
import * as EffectModules from "effect";

export const threadContextProducerShares = (keys: ReadonlyArray<string>) =>
  makeFeatureProducerShares(keys, EffectModules, (key) =>
    NodeURL.fileURLToPath(import.meta.resolve(key)),
  );
