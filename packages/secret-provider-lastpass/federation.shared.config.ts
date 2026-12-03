import * as NodeURL from "node:url";

import {
  type secretProviderNodeShareKeys,
  secretProviderShareConfig,
} from "@t3tools/plugin-api/secret-provider-sharing";

export const lastPassProducerShares = (
  keys: ReadonlyArray<(typeof secretProviderNodeShareKeys)[number]>,
) =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const config = { ...secretProviderShareConfig(key), shareKey: key, import: false as const };
      return [
        [key, config],
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
      ];
    }),
  );
