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
import { FeatureProjectEvidence } from "@t3tools/plugin-api/feature-evidence";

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
  readonly worktrees: number;
  readonly canonicalThreads: ReadonlyArray<string>;
  readonly changedThreads: ReadonlyArray<string>;
}
class ProjectWorkerProbeError extends Schema.TaggedError<ProjectWorkerProbeError>()(
  "ProjectWorkerProbeError",
  {},
) {}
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
    const evidence = yield* FeatureProjectEvidence;
    let evidenceCursor: string | undefined;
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
            const changedThreads = new Set<string>();
            while (true) {
              const changes = yield* evidence.readChanges({
                limit: 100,
                ...(evidenceCursor === undefined ? {} : { cursor: evidenceCursor }),
              });
              for (const change of changes.items)
                if (change.threadId !== null) changedThreads.add(change.threadId);
              evidenceCursor = changes.cursor;
              if (changes.completeness !== "more") break;
            }
            const canonicalThreads: string[] = [];
            let worktrees = yield* context.worktrees({});
            while (true) {
              for (const worktree of worktrees.items) {
                const source = yield* evidence.thread(worktree.threadId);
                const page = yield* source.query({ kind: "thread", limit: 1 });
                for (const item of page.items) canonicalThreads.push(item.id);
              }
              if (worktrees.complete) break;
              worktrees = yield* context.worktrees({ afterThreadId: worktrees.nextThreadId! });
            }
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
              worktrees: canonicalThreads.length,
              canonicalThreads,
              changedThreads: [...changedThreads],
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
  FeatureProjectEvidence,
  streamRunForEach: Stream.runForEach,
};
