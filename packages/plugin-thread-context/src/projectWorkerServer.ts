import { MessageId, type ThreadId } from "@t3tools/contracts";
import {
  FeatureProjectEvidence,
  type FeatureEvidence,
  type FeatureEvidenceKind,
  type FeatureEvidencePage,
  type FeatureEvidenceRecord,
} from "@t3tools/plugin-api/feature-evidence";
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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Hex from "effect/encoding/Hex";

import {
  ProjectIndex,
  ProjectIndexCheckpoint,
  ProjectThreadEvidence,
  projectIndexCollection,
  projectIndexRead,
  projectWorkerDeclaration,
  projectWorkerIdentity,
} from "./projectWorkerMetadata.ts";

const decodeIndex = Schema.decodeUnknownEffect(ProjectIndexCheckpoint);
const equalIndex = Schema.toEquivalence(ProjectIndexCheckpoint);
const decodeLegacyIndex = Schema.decodeUnknownResult(ProjectIndex);
const Frame = Schema.Struct({ ...ProjectIndex.fields, pid: Schema.Int, restored: Schema.Boolean });
const decodeFrame = Schema.decodeUnknownEffect(Frame);
const decodeMessage = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ id: MessageId, text: Schema.String })),
);
const messageDigest = (json: string) =>
  decodeMessage(json).pipe(
    Effect.flatMap(({ id, text }) =>
      Effect.promise(async () => ({
        id,
        sha256: Hex.encode(
          new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
        ),
      })),
    ),
  );
const decodeNode = Schema.decodeEffect(
  Schema.fromJsonString(ProjectThreadEvidence.fields.nodes.value),
);
const decodeSubagent = Schema.decodeEffect(
  Schema.fromJsonString(ProjectThreadEvidence.fields.subagents.value),
);
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(ProjectThreadEvidence.fields.runtimeRequests.value),
);
const decodeProvider = Schema.decodeEffect(
  Schema.fromJsonString(ProjectThreadEvidence.fields.providerThreads.value),
);

const readRecords = Effect.fn("ProjectWorkerFixture.readRecords")(function* <A>(
  source: FeatureEvidence["Service"],
  kind: FeatureEvidenceKind,
  revision: string,
  decode: (json: string) => Effect.Effect<A, Schema.SchemaError>,
) {
  const records: Array<A> = [];
  let cursor: string | null = null;
  do {
    const page: FeatureEvidencePage = yield* source.query({
      kind,
      revision,
      limit: 100,
      ...(cursor === null ? {} : { cursor }),
    });
    for (const item of page.items) {
      let json = "";
      let offset: number | null = 0;
      do {
        const slice: FeatureEvidenceRecord = yield* source.readRecord({
          kind,
          id: item.id,
          revision,
          offset,
          limit: 8_192,
        });
        json += slice.json;
        offset = slice.nextOffset;
      } while (offset !== null);
      records.push(yield* decode(json));
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return records;
});

const readThread = Effect.fn("ProjectWorkerFixture.readThread")(
  function* (evidence: FeatureProjectEvidence["Service"], threadId: ThreadId) {
    const source = yield* evidence.thread(threadId);
    const workspace = yield* source.readWorkspace;
    if (workspace.threadDeleted) return null;
    const { revision } = workspace;
    return {
      threadId,
      messages: yield* readRecords(source, "message", revision, messageDigest),
      nodes: yield* readRecords(source, "node", revision, decodeNode),
      subagents: yield* readRecords(source, "subagent", revision, decodeSubagent),
      runtimeRequests: yield* readRecords(source, "runtime-request", revision, decodeRequest),
      providerThreads: yield* readRecords(source, "provider-thread", revision, decodeProvider),
    } satisfies typeof ProjectThreadEvidence.Type;
  },
  Effect.catchIf(
    (error) => error._tag === "FeatureEvidenceError" && error.reason === "invalid-scope",
    () => Effect.succeed(null),
  ),
);

const catchUpEvidence = Effect.fn("ProjectWorkerFixture.catchUpEvidence")(function* (
  previous: typeof ProjectIndexCheckpoint.Type | null,
  cacheRevision: string,
) {
  const context = yield* FeatureProjectWorker;
  const evidence = yield* FeatureProjectEvidence;
  const resumed = previous?.cacheRevision === cacheRevision ? previous.evidence : null;
  let page = yield* evidence
    .readChanges({
      limit: 100,
      ...(resumed === null ? {} : { cursor: resumed.cursor }),
    })
    .pipe(
      Effect.catchIf(
        (error) => resumed !== null && error.reason === "invalid-input",
        () => evidence.readChanges({ limit: 100 }),
      ),
    );
  const membership = new Map<ThreadId, "present" | "removed">();
  while (true) {
    for (const item of page.items) {
      if (item.threadId !== null) membership.set(item.threadId, item.membership);
    }
    if (page.completeness !== "more") break;
    page = yield* evidence.readChanges({ cursor: page.cursor, limit: 100 });
  }

  const rebuild = page.completeness === "resync-required";
  if (!rebuild && resumed?.cursor === page.cursor)
    return { checkpoint: resumed, changedThreads: [], rebuild };

  const threads = new Map(
    (rebuild ? [] : (resumed?.threads ?? [])).map((thread) => [thread.threadId, thread]),
  );
  if (rebuild) {
    membership.clear();
    let worktrees = yield* context.worktrees({});
    while (true) {
      for (const worktree of worktrees.items) membership.set(worktree.threadId, "present");
      if (worktrees.complete) break;
      worktrees = yield* context.worktrees({ afterThreadId: worktrees.nextThreadId! });
    }
  }
  for (const [threadId, state] of membership) {
    const thread = state === "removed" ? null : yield* readThread(evidence, threadId);
    if (thread === null) threads.delete(threadId);
    else threads.set(threadId, thread);
  }
  return {
    checkpoint: {
      cursor: page.cursor,
      generation: (previous?.evidence?.generation ?? 0) + 1,
      threads: [...threads.values()].sort((a, b) =>
        a.threadId < b.threadId ? -1 : Number(a.threadId !== b.threadId),
      ),
    },
    changedThreads: rebuild ? [] : [...membership.keys()].sort(),
    rebuild,
  };
});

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
  readonly evidenceRebuilt: boolean;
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
    const output = probes;
    if (output === undefined) return yield* new ProjectWorkerProbeError({});
    const previous = yield* reader.read(projectIndexCollection.localId, "cursor");
    const index = previous.record === null ? null : yield* decodeIndex(previous.record.value);
    const modelPath = yield* resources.dataPath("model");
    const evidence = yield* FeatureProjectEvidence;
    const cursors = yield* Queue.sliding<string>(1);
    const wakes = Stream.fromQueue(cursors).pipe(
      Stream.mapEffect((cursor) =>
        evidence.awaitChange(cursor).pipe(
          Effect.catchIf(
            (error) => error.reason === "stale",
            () => Effect.void,
          ),
          Effect.as(null),
        ),
      ),
    );
    let published: typeof Frame.Type | undefined;
    let latest: ProjectWorkerProbe | undefined;
    yield* Effect.addFinalizer(() =>
      latest === undefined ? Effect.void : Queue.offer(output, { ...latest, kind: "stopped" }),
    );
    yield* resources
      .open("indexer", {
        cursor:
          index?.cacheRevision === context.cache.revision
            ? { cacheRevision: index.cacheRevision, version: index.version, text: index.text }
            : null,
        modelPath,
      })
      .pipe(
        Stream.mapEffect((frame) => decodeFrame(frame)),
        // Serialize file publications and evidence wakes through the same checkpoint writer.
        Stream.merge(wakes, { haltStrategy: "left" }),
        Stream.runForEach(
          Effect.fn("ProjectWorkerFixture.commitIndex")(function* (event) {
            const frame = event ?? published;
            if (frame === undefined) return;
            const { pid, restored, ...source } = frame;
            const snapshot = yield* reader.read(projectIndexCollection.localId, "cursor");
            const previous =
              snapshot.record === null ? null : yield* decodeIndex(snapshot.record.value);
            const { checkpoint, changedThreads, rebuild } = yield* catchUpEvidence(
              previous,
              frame.cacheRevision,
            );
            const value = { ...source, evidence: checkpoint };
            const revision =
              previous !== null && equalIndex(previous, value)
                ? snapshot.revision
                : (yield* writer.commit(projectIndexCollection.localId, {
                    mutationId: `checkpoint:${snapshot.revision}`,
                    expectedRevision: snapshot.revision,
                    changes: [{ type: "put", key: "cursor", value }],
                  })).revision;
            published = frame;
            yield* Queue.offer(cursors, checkpoint.cursor);
            if (event === null && revision === snapshot.revision) return;
            const canonicalThreads = checkpoint.threads.map((thread) => thread.threadId);
            latest = {
              kind: "indexed",
              projectId: context.project.projectId,
              generation: context.generation,
              pid,
              cacheDirectory: context.cache.directory,
              restored,
              version: frame.version,
              text: frame.text,
              revision,
              worktrees: canonicalThreads.length,
              canonicalThreads,
              changedThreads,
              evidenceRebuilt: rebuild,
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
  projectStorage: [
    {
      declaration: projectIndexCollection,
      schema: ProjectIndexCheckpoint,
      // A v2 cursor covers execution only. Rebuild the derived projection before resuming.
      migrations: projectIndexCollection.migrations.map((migration) => ({
        ...migration,
        migrate: (value) =>
          Result.map(decodeLegacyIndex(value), (index) => ({ ...index, evidence: null })),
      })),
    },
  ],
  activate: Effect.gen(function* () {
    probes = yield* Queue.sliding<ProjectWorkerProbe>(16);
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
