import type { SecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import type { SecretProviderKind } from "@t3tools/contracts/settings";

import type { ProviderPluginIdentity } from "./release.ts";

export interface ServerSecretProviderPlugin extends ProviderPluginIdentity {
  readonly target: "node";
  readonly providers: ReadonlyArray<{
    readonly localId: string;
    readonly kind: SecretProviderKind;
    readonly driver: SecretProviderDriver;
  }>;
}
