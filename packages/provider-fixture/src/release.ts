import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { fixtureDriverKind, fixtureIdentity, fixtureLocalId } from "./identity.ts";
import { preparationDeclaration, preparationIdentity } from "./preparationMetadata.ts";

export function fixturePreparationRelease(
  nodeEntry: string,
  webEntry: string,
): ProviderPluginRelease {
  return {
    format: 2,
    ...preparationIdentity,
    effectVersion: effectPackageJson.version,
    providers: [],
    preparations: [preparationDeclaration],
    artifacts: {
      node: { entry: nodeEntry, expose: "./preparation" },
      web: { entry: webEntry, expose: "./preparation" },
    },
  };
}

export function fixtureRelease(nodeEntry: string, webEntry: string): ProviderPluginRelease {
  return {
    format: 1,
    ...fixtureIdentity,
    effectVersion: effectPackageJson.version,
    providers: [{ localId: fixtureLocalId, driverKind: fixtureDriverKind, driverOrder: 100 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./provider" },
      web: { entry: webEntry, expose: "./provider" },
    },
  };
}

export function fixtureUsageRelease(nodeEntry: string, webEntry: string): ProviderPluginRelease {
  const release = fixtureRelease(nodeEntry, webEntry);
  return {
    ...release,
    providers: release.providers.map((provider) => ({ ...provider, usageOrder: 100 })),
    artifacts: { ...release.artifacts, node: { entry: nodeEntry, expose: "./usage-provider" } },
  };
}
