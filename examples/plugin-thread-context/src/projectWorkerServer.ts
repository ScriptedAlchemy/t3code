import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import {
  FeatureProjectWorker,
  FeatureProjectWorkerResources,
  type FeatureProjectWorkerImplementation,
} from "@t3tools/plugin-api/feature-project-workers";
import {
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  ProjectIndex,
  projectIndexCollection,
  projectIndexRead,
  projectWorkerDeclaration,
  projectWorkerIdentity,
} from "./projectWorkerMetadata.ts";

const decodeIndex = Schema.decodeUnknownEffect(ProjectIndex);
const decodeFrame = Schema.decodeUnknownEffect(
  Schema.Struct({ ...ProjectIndex.fields, pid: Schema.Int, restored: Schema.Boolean }),
);
export interface ProjectWorkerProbe {
  readonly kind: "indexed" | "stopped";
  readonly projectId: string;
  readonly generation: string;
  readonly pid: number;
  readonly cacheDirectory: string;
  readonly restored: boolean;
  readonly version: number;
  readonly text: string;
  readonly revision: number;
  readonly replayed: boolean;
  readonly cursorVersion: number | null;
}
class ProjectWorkerProbeError extends Schema.TaggedError<
  ProjectWorkerProbeError,
  { readonly brand: unique symbol }
>()("ProjectWorkerProbeError", {}) {}
let probes: Queue.Queue<ProjectWorkerProbe> | undefined;
export const takeProjectWorkerProbe = Effect.fn("ProjectWorkerFixture.takeProbe")(() =>
  Effect.suspend(() =>
    probes === undefined ? Effect.fail(new ProjectWorkerProbeError({})) : Queue.take(probes),
  ),
);

const worker: FeatureProjectWorkerImplementation = {
  declaration: projectWorkerDeclaration,
  run: Effect.gen(function* () {
    const context = yield* FeatureProjectWorker;
    const resources = yield* FeatureProjectWorkerResources;
    const reader = yield* FeatureProjectStorage;
    const writer = yield* FeatureProjectStorageWriter;
    const output = probes;
    if (output === undefined) return yield* new ProjectWorkerProbeError({});
    const previous = yield* reader.read(projectIndexCollection.localId, "cursor");
    const index = previous.record === null ? null : yield* decodeIndex(previous.record.value);
    const modelPath = yield* resources.dataPath("model");
    let latest: ProjectWorkerProbe | undefined;
    yield* Effect.addFinalizer(() =>
      latest === undefined ? Effect.void : Queue.offer(output, { ...latest, kind: "stopped" }),
    );
    yield* resources
      .open("indexer", {
        cursor: index?.cacheRevision === context.cache.revision ? index : null,
        modelPath,
      })
      .pipe(
        Stream.mapEffect((frame) => decodeFrame(frame)),
        Stream.runForEach(
          Effect.fn("ProjectWorkerFixture.commitIndex")(function* (frame) {
            const { pid, restored, ...value } = frame;
            const snapshot = yield* reader.read(projectIndexCollection.localId, "cursor");
            const receipt = yield* writer.commit(projectIndexCollection.localId, {
              mutationId: `${frame.cacheRevision}:${frame.version}`,
              expectedRevision: snapshot.revision,
              changes: [{ type: "put", key: "cursor", value }],
            });
            latest = {
              kind: "indexed",
              projectId: context.project.projectId,
              generation: context.generation,
              pid,
              cacheDirectory: context.cache.directory,
              restored,
              version: frame.version,
              text: frame.text,
              revision: receipt.revision,
              replayed: receipt.replayed,
              cursorVersion: index?.version ?? null,
            };
            yield* Queue.offer(output, latest);
          }),
        ),
      );
  }),
};

export const featurePlugin = {
  ...projectWorkerIdentity,
  target: "node",
  projectWorkers: [worker],
  projectStorage: [{ declaration: projectIndexCollection, schema: ProjectIndex, migrations: [] }],
  activate: Effect.gen(function* () {
    probes = yield* Queue.bounded<ProjectWorkerProbe>(16);
    return [
      implementFeatureOperation(
        projectIndexRead,
        Effect.fn("ProjectWorkerFixture.readIndex")(function* () {
          const reader = yield* FeatureProjectStorage;
          return yield* reader.read(projectIndexCollection.localId, "cursor");
        }),
      ),
    ];
  }),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureProjectWorker,
  FeatureProjectWorkerResources,
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
  streamRunForEach: Stream.runForEach,
};
