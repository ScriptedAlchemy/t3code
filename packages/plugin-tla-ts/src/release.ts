import type { FeatureProjectWorkerDeclaration } from "@t3tools/plugin-api/feature-project-workers";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import { contextDeclaration, identity, resultsOperation, toolDeclaration } from "./operation.ts";

export function tlaRelease(worker: FeatureProjectWorkerDeclaration, nodeEntry: string) {
  const { localId, version, scope, access } = resultsOperation;
  return {
    format: 29,
    ...featureHostCompatibility,
    ...identity,
    evidence: { version: "1" },
    operations: [{ localId, version, scope, access }],
    contributions: [],
    contexts: [contextDeclaration],
    tools: [toolDeclaration],
    projectWorkers: [worker],
    artifacts: { node: { entry: nodeEntry, expose: "./feature" } },
  } as const satisfies FeaturePluginRelease;
}
