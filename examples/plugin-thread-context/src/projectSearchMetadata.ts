import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  FeatureProjectStorageError,
  FeatureProjectStorageRecord,
  type FeatureProjectCollectionDeclaration,
} from "@t3tools/plugin-api/feature-project-storage";
import type {
  FeatureProjectWorkerDeclaration,
  FeatureProjectWorkerResource,
} from "@t3tools/plugin-api/feature-project-workers";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const projectWorkerIdentity = {
  pluginId: "t3/project-search-fixture",
  releaseId: "project-search-v1",
  hostApiVersion: "1",
} as const;

/** The names one project's source file exports, with the digest of the bytes they came from. */
export const ProjectIndex = Schema.Struct({
  file: Schema.String,
  sha256: Schema.String,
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

export interface ProjectWorkerTarget {
  readonly platform: FeatureProjectWorkerResource["platforms"][number];
  readonly architecture: FeatureProjectWorkerResource["architectures"][number];
}

/** An installed worker resource names only the platform and architecture of its companion variant. */
export const projectWorkerDeclaration = ({ platform, architecture }: ProjectWorkerTarget) =>
  ({
    localId: "index",
    version: 1,
    resources: [
      {
        localId: "indexer",
        kind: "node-worker",
        path: "project-search-worker.mjs",
        sha256: "10003074639a2d2b4991f9eecb49087749dad93514421188a0abbcc3c994ae15",
        size: 1545,
        platforms: [platform],
        architectures: [architecture],
        maxInputBytes: 1024,
        maxFrameBytes: 16_384,
      },
    ],
  }) satisfies FeatureProjectWorkerDeclaration;

export function projectWorkerRelease(target: ProjectWorkerTarget): FeaturePluginRelease {
  return {
    format: 29,
    ...projectWorkerIdentity,
    ...featureHostCompatibility,
    projectWorkers: [projectWorkerDeclaration(target)],
    projectStorage: [projectIndexCollection],
    operations: [
      { localId: projectIndexRead.localId, version: "1", scope: "project", access: "read" },
    ],
    contributions: [
      { kind: "navigation.page", localId: "details", order: 0, title: "Project index" },
      { kind: "search.source", localId: "index", order: 0 },
    ],
    // Packaging the companion replaces the web entry with its verified path.
    artifacts: {
      node: { entry: "node/mf-manifest.json", expose: "./project-worker-search" },
      web: { entry: "/unavailable/mf-manifest.json", expose: "./project-worker-search" },
    },
  };
}
