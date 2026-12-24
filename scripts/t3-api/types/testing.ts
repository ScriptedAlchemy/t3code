/** The published types of `t3_api/testing`. A plugin's type check reads this file alone. */
import type { ModuleFederation } from "@module-federation/runtime";
import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import type * as Effect from "effect/Effect";

type HostShares = NonNullable<Parameters<ModuleFederation["registerShared"]>[0]>;

export declare const featureNodeShares: HostShares;
export declare const providerNodeShares: HostShares;
export declare const secretProviderNodeShares: HostShares;

/** Loads one exposed module of a built Node plugin the way T3 Code does. */
export declare const loadNodePluginArtifact: (
  input: {
    readonly pluginId: string;
    readonly releaseId: string;
    readonly artifact: { readonly entry: string; readonly expose: string };
  },
  shared: HostShares,
) => Promise<unknown>;

/** Reads and checks a provider plugin's `provider.json`. */
export declare const fetchRemoteRelease: (
  url: string,
) => Effect.Effect<{ readonly source: string; readonly release: ProviderPluginRelease }, Error>;
