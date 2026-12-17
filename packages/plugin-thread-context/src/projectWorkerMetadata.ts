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
  pluginId: "t3/project-worker-fixture",
  releaseId: "project-worker-v1",
  hostApiVersion: "1",
} as const;

export const ProjectIndex = Schema.Struct({
  cacheRevision: Schema.String,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  text: Schema.String,
  bytes: Schema.Int,
  model: Schema.String,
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
  restart: { attempts: 2, delayMs: 100 },
  evidence: { version: "1" },
  resources: [
    {
      localId: "indexer",
      kind: "node-worker",
      path: "project-worker.mjs",
      sha256: "e7a61396c9266a71178b80449bd6cbc1d6b029c635a89c2df396664a75a6db22",
      size: 2208,
      platforms: ["linux", "darwin", "win32"],
      architectures: ["x64", "arm64"],
      maxInputBytes: 16_384,
      maxFrameBytes: 16_384,
    },
    {
      localId: "model",
      kind: "data",
      path: "project-worker-model.txt",
      sha256: "a853e37559465bee53e405a81ccd3badad092e64e6d96fba095976328a83b75f",
      size: 26,
      platforms: ["linux", "darwin", "win32"],
      architectures: ["x64", "arm64"],
      maxInputBytes: 1,
      maxFrameBytes: 1,
    },
  ],
} as const satisfies FeatureProjectWorkerDeclaration;

export function projectWorkerRelease(nodeEntry: string, webEntry?: string): FeaturePluginRelease {
  return {
    format: 28,
    ...projectWorkerIdentity,
    ...featureHostCompatibility,
    projectWorkers: [projectWorkerDeclaration],
    projectStorage: [projectIndexCollection],
    operations: [
      { localId: projectIndexRead.localId, version: "1", scope: "project", access: "read" },
    ],
    contributions: webEntry
      ? [
          { kind: "navigation.page", localId: "details", order: 0, title: "Project index" },
          { kind: "search.source", localId: "index", order: 0 },
        ]
      : [],
    artifacts: {
      node: { entry: nodeEntry, expose: "./project-worker" },
      ...(webEntry && { web: { entry: webEntry, expose: "./project-worker-search" } }),
    },
  };
}
