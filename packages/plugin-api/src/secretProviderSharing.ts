import effectPackageJson from "effect/package.json" with { type: "json" };

import {
  SECRET_PROVIDER_PLUGIN_API_VERSION,
  type SecretProviderPluginRelease,
} from "./secretProviderRelease.ts";
import { makeProviderHostShares, providerShareConfig } from "./sharing.ts";

export const secretProviderHostCompatibility = {
  hostApiVersion: SECRET_PROVIDER_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
} as const;

export function validateSecretProviderCompatibility(release: SecretProviderPluginRelease) {
  if (
    release.hostApiVersion !== secretProviderHostCompatibility.hostApiVersion ||
    release.effectVersion !== secretProviderHostCompatibility.effectVersion
  )
    throw new Error("The secret provider release is incompatible with this host.");
}

export const secretProviderNodeShareKeys = [
  "@t3tools/contracts",
  "@t3tools/plugin-api/secret-provider-release",
  "@t3tools/provider-core/server/snapshotProbe",
  "@t3tools/secret-provider-core/shared/definition",
  "@t3tools/secret-provider-core/server/driver",
  "@t3tools/shared/shell",
  "effect/Context",
  "effect/Effect",
  "effect/Schema",
  "effect/Scope",
  "effect/Stream",
  "effect/Option",
  "effect/Duration",
  "effect/FileSystem",
  "effect/crypto/SecureRandom",
  "effect/process/ChildProcess",
  "effect/process/ChildProcessSpawner",
] as const;

export const secretProviderShareConfig = providerShareConfig;
export const makeSecretProviderHostShares = makeProviderHostShares;
