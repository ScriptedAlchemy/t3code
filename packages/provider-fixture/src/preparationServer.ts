import type { ServerProviderPlugin } from "@t3tools/plugin-api/server";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";

import { preparationDeclaration, preparationIdentity } from "./preparationMetadata.ts";

export const providerPlugin = {
  ...preparationIdentity,
  target: "node",
  providers: [],
  preparations: [
    {
      declaration: preparationDeclaration,
      prepare: Effect.fn("FixturePreparation.prepare")(function* (request) {
        const host = yield* ProviderHost.ProviderHost;
        return {
          config: { model: `prepared-${request.config.model}` },
          environment: [
            { name: "T3_FIXTURE_PREPARATION", value: host.paths.stateDir, sensitive: false },
          ],
          continuationKey: "fixture-resources-v1",
        };
      }),
    },
  ],
} satisfies ServerProviderPlugin<ProviderHost.ProviderHost>;
