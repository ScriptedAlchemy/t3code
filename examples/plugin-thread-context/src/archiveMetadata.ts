import { defineFeatureScreenOperation } from "@t3tools/plugin-api/feature";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

export const archiveIdentity = {
  pluginId: "t3/archive-fixture",
  releaseId: "archive-v1",
  hostApiVersion: "1",
} as const;

/** One read fills both screens, for the whole environment: no project or thread is named. */
export const readArchive = defineFeatureScreenOperation({
  localId: "read-archive",
  version: "1",
  scope: "environment",
});

export function archiveRelease(entry: string) {
  return {
    format: 29,
    ...archiveIdentity,
    ...featureHostCompatibility,
    operations: [
      {
        localId: readArchive.localId,
        version: readArchive.version,
        scope: readArchive.scope,
        access: readArchive.access,
      },
    ],
    screens: [
      {
        localId: "search",
        title: "Search the archive",
        description: "Finds text in this environment's old notes",
        operationId: readArchive.localId,
      },
      {
        localId: "note",
        title: "Archived note",
        operationId: readArchive.localId,
        linkOnly: true,
      },
    ],
    tools: [
      {
        localId: "archive",
        title: "Search archived notes",
        description: "Search this environment's archived notes, or read one of them.",
        access: "read",
        operationId: readArchive.localId,
      },
    ],
    contributions: [],
    artifacts: { node: { entry, expose: "./feature" } },
  } as const satisfies FeaturePluginRelease;
}
