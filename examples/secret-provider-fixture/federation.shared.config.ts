import * as NodeURL from "node:url";

import { shareContractSubpaths } from "@t3tools/plugin-api/contracts-sharing";
import { secretProviderShareConfig } from "@t3tools/plugin-api/secret-provider-sharing";

export const fixtureSecretProducerShares = (keys: ReadonlyArray<string>) =>
  shareContractSubpaths(
    Object.fromEntries(
      keys.flatMap((key) => {
        const config = { ...secretProviderShareConfig(key), shareKey: key, import: false as const };
        return [
          [key, config],
          [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
        ];
      }),
    ),
    (request) => NodeURL.fileURLToPath(import.meta.resolve(request)),
  );
