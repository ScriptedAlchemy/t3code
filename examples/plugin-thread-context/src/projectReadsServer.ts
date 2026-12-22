import {
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  markerResource,
  markerWorker,
  projectReadsIdentity,
  readProjectWork,
} from "./projectReadsMetadata.ts";

export const runtimeIdentity = { FeatureServiceInvocation, effectGen: Effect.gen };

const decodeMarker = Schema.decodeUnknownEffect(Schema.Struct({ marker: Schema.String }));

const read = Effect.fn("ProjectReads.read")(
  function* (input: typeof readProjectWork.input.Type) {
    const {
      queryProjectRoot,
      readProjectWorktrees,
      queryProjectWorktree,
      readProjectFolder,
      readOpenPullRequests,
    } = yield* FeatureServiceInvocation;
    if (input.folder) {
      return {
        worktrees: null,
        marker: null,
        root: null,
        folder: readProjectFolder ? yield* readProjectFolder : null,
        pullRequests: null,
      };
    }
    const root =
      input.root && queryProjectRoot
        ? yield* queryProjectRoot(markerWorker.localId, markerResource.localId, null).pipe(
            Effect.as("read"),
            Effect.catch(({ reason }) => Effect.succeed(reason)),
          )
        : null;
    const marker =
      input.worktreeId === undefined || !queryProjectWorktree
        ? null
        : (yield* queryProjectWorktree(
            markerWorker.localId,
            markerResource.localId,
            null,
            input.worktreeId,
          ).pipe(Effect.flatMap(decodeMarker))).marker;
    return {
      worktrees: readProjectWorktrees ? yield* readProjectWorktrees : null,
      marker,
      root,
      folder: null,
      pullRequests: readOpenPullRequests ? yield* readOpenPullRequests : null,
    };
  },
  Effect.mapError(() => "unavailable" as const),
);

export const featurePlugin = {
  ...projectReadsIdentity,
  target: "node",
  projectWorkers: [{ declaration: markerWorker, run: Effect.never }],
  activate: Effect.succeed([implementFeatureOperation(readProjectWork, read)]),
} satisfies ServerFeaturePlugin;
