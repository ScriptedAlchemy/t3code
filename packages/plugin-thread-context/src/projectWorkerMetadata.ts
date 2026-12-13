import {
  MessageId,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  ThreadId,
} from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { FeatureProjectEvidenceChanges } from "@t3tools/plugin-api/feature-evidence";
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

export const ProjectThreadEvidence = Schema.Struct({
  threadId: ThreadId,
  messages: Schema.Array(Schema.Struct({ id: MessageId, sha256: Schema.String })),
  nodes: Schema.Array(
    Schema.Struct({
      id: OrchestrationV2ExecutionNode.fields.id,
      status: OrchestrationV2ExecutionNode.fields.status,
    }),
  ),
  subagents: Schema.Array(
    Schema.Struct({
      id: OrchestrationV2Subagent.fields.id,
      status: OrchestrationV2Subagent.fields.status,
    }),
  ),
  runtimeRequests: Schema.Array(
    Schema.Struct({
      id: OrchestrationV2RuntimeRequest.fields.id,
      status: OrchestrationV2RuntimeRequest.fields.status,
    }),
  ),
  providerThreads: Schema.Array(
    Schema.Struct({
      id: OrchestrationV2ProviderThread.fields.id,
      status: OrchestrationV2ProviderThread.fields.status,
    }),
  ),
});

export const ProjectEvidenceCheckpoint = Schema.Struct({
  cursor: FeatureProjectEvidenceChanges.fields.cursor,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  threads: Schema.Array(ProjectThreadEvidence),
});

export const ProjectIndexCheckpoint = Schema.Struct({
  ...ProjectIndex.fields,
  evidence: Schema.NullOr(ProjectEvidenceCheckpoint),
});

export const projectIndexMigration = {
  id: "project-worker-evidence-checkpoint",
  checksum: "1b8694b030c552011df3d15feb5906428db12522d206ccf79f2609082305fccd",
  fromVersion: 1,
  toVersion: 2,
} as const;

const projectMessageMigration = {
  id: "project-worker-message-digests",
  checksum: "37c33d04d0a1dd5c9f6e0d3228cd29f718d2fda4815210361952af8fe5007303",
  fromVersion: 2,
  toVersion: 3,
} as const;

export const projectIndexCollection = {
  localId: "index",
  schemaVersion: 3,
  minimumReaderVersion: 3,
  migrations: [projectIndexMigration, projectMessageMigration],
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
  evidence: { version: "2" },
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
    format: 29,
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
