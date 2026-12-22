import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import {
  threadContextIdentity,
  threadContextStateV1Identity,
  threadContextPagesIdentity,
} from "./identity.ts";
import { threadContextStateDeclaration, threadContextStateV1Declaration } from "./stateMetadata.ts";

export function threadContextRelease(
  nodeEntry: string,
  webEntry = "/federation/thread-context/mf-manifest.json",
) {
  return {
    format: 2,
    ...threadContextIdentity,
    ...featureHostCompatibility,
    state: threadContextStateDeclaration,
    operations: [{ localId: "thread-context", version: "1", scope: "thread", access: "read" }],
    contributions: [{ localId: "context", kind: "toolbar", order: 40 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./feature" },
      web: { entry: webEntry, expose: "./ui" },
    },
  } as const satisfies FeaturePluginRelease;
}

export function threadContextStateV1Release(
  nodeEntry: string,
  webEntry = "/federation/thread-context/mf-manifest.json",
) {
  const current = threadContextRelease(nodeEntry, webEntry);
  return {
    ...current,
    ...threadContextStateV1Identity,
    format: 2,
    state: threadContextStateV1Declaration,
    artifacts: {
      node: { entry: nodeEntry, expose: "./feature-state-v1" },
      web: { entry: webEntry, expose: "./ui-state-v1" },
    },
  } as const satisfies FeaturePluginRelease;
}

export function threadContextPagesRelease(nodeEntry: string) {
  const current = threadContextRelease(nodeEntry);
  return {
    ...current,
    ...threadContextPagesIdentity,
    format: 29,
    contributions: [
      {
        localId: "guide",
        kind: "navigation.page",
        order: 1,
        title: "Context guide",
        searchTerms: ["tutorial"],
      },
      {
        localId: "preferences",
        kind: "settings.page",
        order: 2,
        title: "Context preferences",
        searchTerms: ["customize"],
        fields: [
          {
            id: "labels",
            kind: "boolean",
            label: "Show context labels",
            scopes: ["environment", "project"],
            default: false,
          },
        ],
      },
      { localId: "find", kind: "search.source", order: 3 },
    ],
    artifacts: {
      node: { entry: nodeEntry, expose: "./feature-v2" },
      web: { ...current.artifacts.web, expose: "./pages" },
    },
  } as const satisfies FeaturePluginRelease;
}
