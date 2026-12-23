import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import type { FeatureProjectWorkerDeclaration } from "@t3tools/plugin-api/feature-project-workers";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const projectReadsIdentity = {
  pluginId: "t3/project-reads-fixture",
  releaseId: "project-reads-v1",
  hostApiVersion: "1",
} as const;

export const markerResource = {
  localId: "marker",
  kind: "node-worker",
  protocol: "query-v1",
  path: "worktree-marker.mjs",
  sha256: "2e97768414dfe4d5b5bc78886c8725c87f7207432f5b4f89022b3c9db7d267ca",
  size: 640,
  platforms: ["linux", "darwin", "win32"],
  architectures: ["x64", "arm64"],
  maxInputBytes: 16_384,
  maxFrameBytes: 16_384,
} as const;

export const markerWorker = {
  localId: "worktrees",
  version: 1,
  resources: [markerResource],
} as const satisfies FeatureProjectWorkerDeclaration;

const Worktree = Schema.Struct({
  id: Schema.String,
  repositoryId: Schema.String,
  name: Schema.String,
  branch: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
});
const PullRequest = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  isDraft: Schema.Boolean,
  author: Schema.NullOr(Schema.String),
  headBranch: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  url: Schema.String,
});

/** Each read is null on a host, or for a release, that does not offer it. */
export const readProjectWork = defineFeatureOperation({
  localId: "read-project-work",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.Struct({
    worktreeId: Schema.optionalKey(Schema.String),
    root: Schema.optionalKey(Schema.Boolean),
    folder: Schema.optionalKey(Schema.Literal(true)),
  }),
  output: Schema.Struct({
    worktrees: Schema.NullOr(
      Schema.Struct({
        worktrees: Schema.Array(Worktree),
        truncated: Schema.Boolean,
        partial: Schema.Boolean,
      }),
    ),
    marker: Schema.NullOr(Schema.String),
    /** "read", or why the host refused the project's own folder. */
    root: Schema.NullOr(Schema.String),
    folder: Schema.NullOr(
      Schema.Struct({
        files: Schema.Array(Schema.Struct({ path: Schema.String, size: Schema.Int })),
        repositories: Schema.Array(
          Schema.Struct({ path: Schema.String, repositoryId: Schema.String }),
        ),
        truncated: Schema.Boolean,
        partial: Schema.Boolean,
      }),
    ),
    pullRequests: Schema.NullOr(
      Schema.Struct({
        pullRequests: Schema.Array(PullRequest),
        truncated: Schema.Boolean,
        failures: Schema.Array(Schema.String),
        observedAt: Schema.NullOr(Schema.String),
      }),
    ),
  }),
  error: Schema.Literal("unavailable"),
});

export function projectReadsRelease(entry: string, declared = true): FeaturePluginRelease {
  return {
    format: 29,
    ...projectReadsIdentity,
    ...featureHostCompatibility,
    ...(declared && {
      evidence: {
        version: "3",
        openPullRequests: true,
        projectWorktrees: true,
        projectFolder: true,
      },
    }),
    projectWorkers: [markerWorker],
    operations: [
      {
        localId: readProjectWork.localId,
        version: readProjectWork.version,
        scope: readProjectWork.scope,
        access: readProjectWork.access,
      },
    ],
    contributions: [],
    artifacts: { node: { entry, expose: "./feature" } },
  };
}
