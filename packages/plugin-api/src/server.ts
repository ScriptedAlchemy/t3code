import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";

import type { ProviderPluginIdentity } from "./release.ts";

import type { ProviderPreparationImplementation } from "./providerPreparation.ts";
import type { UsageLimitSourceImplementation } from "./usageLimitSource.ts";

export interface ServerProviderPlugin<R = never, UsageR = unknown> extends ProviderPluginIdentity {
  readonly target: "node";
  readonly preparations?: ReadonlyArray<ProviderPreparationImplementation<R>>;
  /** Must match the release's `usageLimitSources` declaration. */
  readonly usageLimitSources?: ReadonlyArray<UsageLimitSourceImplementation>;
  readonly providers: ReadonlyArray<{
    readonly localId: string;
    readonly driverKind: ProviderDriverKind;
    readonly driver: AnyProviderDriver<R, UsageR>;
  }>;
}
