import * as NodeURL from "node:url";

import { shareContractSubpaths } from "@t3tools/plugin-api/contracts-sharing";
import { makeFeatureProducerShares } from "@t3tools/plugin-api/feature-sharing";
import * as EffectModules from "effect";

const resolve = (request: string) => NodeURL.fileURLToPath(import.meta.resolve(request));

export const threadContextProducerShares = (keys: ReadonlyArray<string>) =>
  shareContractSubpaths(makeFeatureProducerShares(keys, EffectModules, resolve), resolve);
