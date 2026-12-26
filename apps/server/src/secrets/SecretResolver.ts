import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SecretProviderCatalog from "./SecretProviderCatalog.ts";
import * as Settings from "../serverSettings.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    const catalog = yield* SecretProviderCatalog.SecretProviderCatalog;
    return SecretResolverCore.layer({
      drivers: catalog.drivers,
      isAvailable: catalog.isAvailable,
      secretProviders: serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.secretProviders),
        Effect.orElseSucceed((): ServerSettings["secretProviders"] => ({})),
      ),
    });
  }),
);
