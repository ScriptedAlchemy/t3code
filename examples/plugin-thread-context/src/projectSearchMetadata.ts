import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  FeatureProjectStorageError,
  FeatureProjectStorageRecord,
  type FeatureProjectCollectionDeclaration,
} from "@t3tools/plugin-api/feature-project-storage";
import type { FeatureProjectWorkerDeclaration } from "@t3tools/plugin-api/feature-project-workers";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const projectWorkerIdentity = {
  pluginId: "t3/project-search-fixture",
  releaseId: "project-search-v1",
  hostApiVersion: "1",
} as const;

export const ProjectIndex = Schema.Struct({
  keys: Schema.Array(Schema.String),
});

export const projectIndexCollection = {
  localId: "index",
  schemaVersion: 1,
  minimumReaderVersion: 1,
  migrations: [],
} as const satisfies FeatureProjectCollectionDeclaration;

export const projectIndexRead = defineFeatureOperation({
  localId: "project-index",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({
    revision: Schema.Int,
    record: Schema.NullOr(FeatureProjectStorageRecord),
  }),
  error: FeatureProjectStorageError,
});

export const projectWorkerDeclaration = {
  localId: "index",
  version: 1,
} as const satisfies FeatureProjectWorkerDeclaration;

export function projectWorkerRelease(nodeEntry: string, webEntry: string): FeaturePluginRelease {
  return {
    format: 29,
    ...projectWorkerIdentity,
    ...featureHostCompatibility,
    projectWorkers: [projectWorkerDeclaration],
    projectStorage: [projectIndexCollection],
    operations: [
      { localId: projectIndexRead.localId, version: "1", scope: "project", access: "read" },
    ],
    contributions: [
      { kind: "navigation.page", localId: "details", order: 0, title: "Project index" },
      { kind: "search.source", localId: "index", order: 0 },
    ],
    artifacts: {
      node: { entry: nodeEntry, expose: "./project-worker-search" },
      web: { entry: webEntry, expose: "./project-worker-search" },
    },
  };
}
