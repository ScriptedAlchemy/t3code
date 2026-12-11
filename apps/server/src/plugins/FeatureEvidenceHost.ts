import { PluginOperationScope, RunId } from "@t3tools/contracts";
import {
  FeatureEvidence,
  FeatureEvidenceChanges,
  FeatureEvidenceChangesQuery,
  FeatureEvidenceError,
  FeatureEvidencePage,
  FeatureEvidenceQuery,
  FeatureEvidenceRecord,
  FeatureEvidenceRecordQuery,
  FeatureEvidenceWorkspace,
} from "@t3tools/plugin-api/feature-evidence";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { freezeDecodedInput } from "./DomainPlanner.ts";

const Cursor = Schema.fromJsonString(
  Schema.Struct({
    scope: PluginOperationScope,
    revision: FeatureEvidencePage.fields.revision,
    kind: FeatureEvidenceQuery.fields.kind,
    runId: Schema.NullOr(RunId),
    afterId: Schema.String.check(Schema.isMaxLength(512)),
  }),
);
const decodeCursor = Schema.decodeUnknownEffect(Cursor);
const encodeCursor = Schema.encodeEffect(Cursor);
const decodeQuery = Schema.decodeUnknownEffect(FeatureEvidenceQuery);
const decodeRecordQuery = Schema.decodeUnknownEffect(FeatureEvidenceRecordQuery);
const decodeChangesQuery = Schema.decodeUnknownEffect(FeatureEvidenceChangesQuery);
const decodeScope = Schema.decodeUnknownEffect(PluginOperationScope);
const decodeWorkspace = Schema.decodeEffect(FeatureEvidenceWorkspace);
const decodePage = Schema.decodeEffect(FeatureEvidencePage);
const decodeRecord = Schema.decodeEffect(FeatureEvidenceRecord);
const decodeChanges = Schema.decodeEffect(FeatureEvidenceChanges);
const isEvidenceError = Schema.is(FeatureEvidenceError);

export const unavailableEvidence = (reason: "undeclared" | "unavailable") => {
  const fail = () => Effect.fail(new FeatureEvidenceError({ reason }));
  return FeatureEvidence.of({
    readWorkspace: Effect.suspend(fail),
    query: fail,
    readRecord: fail,
    readChanges: fail,
  });
};

export class FeatureEvidenceHost extends Context.Service<
  FeatureEvidenceHost,
  {
    readonly bind: (input: {
      readonly scope: PluginOperationScope;
      readonly isCurrent: Effect.Effect<boolean>;
    }) => FeatureEvidence["Service"];
  }
>()("t3/plugins/FeatureEvidenceHost") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;

  return FeatureEvidenceHost.of({
    bind: ({ scope: inputScope, isCurrent }) => {
      const scope = Object.freeze({ ...inputScope });
      const current = Effect.gen(function* () {
        if (!(yield* isCurrent)) return yield* new FeatureEvidenceError({ reason: "stale" });
      });
      const workspace = Effect.gen(function* () {
        yield* decodeScope(scope).pipe(
          Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-scope" })),
        );
        if (scope.environmentId !== environmentId)
          return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
        const project = yield* projects.get(scope.projectId, { includeDeleted: true });
        const thread = yield* projections.findThread(scope.threadId);
        if (Option.isNone(project) || thread === null || thread.projectId !== scope.projectId)
          return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
        const pruned = yield* events.prunedThroughSequence;
        const sequence = yield* events.scopeRevision(scope);
        const watermark = Math.max(pruned, yield* events.latestApplicationSequence);
        return {
          scope,
          // Pruning may remove the scope's last event; the prune mark prevents revisions regressing.
          revision: `core:${Math.max(sequence, pruned)}`,
          watermark,
          projectTitle: project.value.title.slice(0, 2_048),
          threadTitle: thread.title.slice(0, 2_048),
          workspaceRoot: project.value.workspaceRoot,
          cwd: thread.worktreePath ?? project.value.workspaceRoot,
          worktreePath: thread.worktreePath,
          branch: thread.branch,
          projectDeleted: project.value.deletedAt !== null,
          threadDeleted: thread.deletedAt !== null,
          projectArchived: project.value.archivedAt !== null,
          threadArchived: thread.archivedAt !== null,
        } satisfies FeatureEvidenceWorkspace;
      });
      const read = <A, E>(
        allowDeleted: boolean,
        callback: (snapshot: FeatureEvidenceWorkspace) => Effect.Effect<A, E>,
      ) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* current;
              const snapshot = yield* workspace;
              if (!allowDeleted && (snapshot.projectDeleted || snapshot.threadDeleted))
                return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
              return yield* callback(snapshot);
            }),
          )
          .pipe(
            NodeSqliteClient.readOnly,
            Effect.tap(() => current),
            Effect.mapError((cause) =>
              isEvidenceError(cause) ? cause : new FeatureEvidenceError({ reason: "internal" }),
            ),
            Effect.map(freezeDecodedInput),
          );

      return FeatureEvidence.of({
        readWorkspace: read(true, decodeWorkspace),
        query: Effect.fn("FeatureEvidence.query")(function* (input) {
          const query = yield* decodeQuery(input).pipe(
            Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
          );
          const cursor =
            query.cursor === undefined
              ? undefined
              : yield* decodeCursor(query.cursor).pipe(
                  Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
                );
          if (
            cursor !== undefined &&
            (cursor.scope.environmentId !== scope.environmentId ||
              cursor.scope.projectId !== scope.projectId ||
              cursor.scope.threadId !== scope.threadId ||
              cursor.kind !== query.kind ||
              cursor.runId !== (query.runId ?? null) ||
              (query.revision !== undefined && query.revision !== cursor.revision))
          )
            return yield* new FeatureEvidenceError({ reason: "invalid-input" });
          return yield* read(false, (snapshot) =>
            Effect.gen(function* () {
              if ((cursor?.revision ?? query.revision ?? snapshot.revision) !== snapshot.revision)
                return yield* new FeatureEvidenceError({ reason: "stale" });
              const rows = yield* projections.readEvidenceRecords({
                threadId: scope.threadId,
                kind: query.kind,
                ...(query.runId === undefined ? {} : { runId: query.runId }),
                ...(cursor === undefined ? {} : { afterId: cursor.afterId }),
                limit: query.limit + 1,
              });
              const items = rows.slice(0, query.limit);
              const last = items.at(-1);
              const more = rows.length > query.limit;
              const nextCursor =
                more && last !== undefined
                  ? yield* encodeCursor({
                      scope,
                      revision: snapshot.revision,
                      kind: query.kind,
                      runId: query.runId ?? null,
                      afterId: last.id,
                    })
                  : null;
              return yield* decodePage({
                revision: snapshot.revision,
                watermark: snapshot.watermark,
                items,
                nextCursor,
                completeness: more ? "more" : "complete",
              });
            }),
          );
        }),
        readRecord: Effect.fn("FeatureEvidence.readRecord")(function* (input) {
          const query = yield* decodeRecordQuery(input).pipe(
            Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
          );
          return yield* read(false, (snapshot) =>
            Effect.gen(function* () {
              if (query.revision !== snapshot.revision)
                return yield* new FeatureEvidenceError({ reason: "stale" });
              const record = yield* projections.readEvidenceRecord({
                ...query,
                threadId: scope.threadId,
              });
              if (record === null) return yield* new FeatureEvidenceError({ reason: "not-found" });
              if (query.offset > record.characters)
                return yield* new FeatureEvidenceError({ reason: "invalid-input" });
              const nextOffset = query.offset + record.readCharacters;
              const more = nextOffset < record.characters;
              return yield* decodeRecord({
                revision: snapshot.revision,
                encoding: "orchestration-v2-json",
                json: record.json,
                characters: record.characters,
                nextOffset: more ? nextOffset : null,
                completeness: more ? "more" : "complete",
              });
            }),
          );
        }),
        readChanges: Effect.fn("FeatureEvidence.readChanges")(function* (input) {
          const query = yield* decodeChangesQuery(input).pipe(
            Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
          );
          return yield* read(true, (snapshot) =>
            Effect.gen(function* () {
              const throughSequence = query.throughSequence ?? snapshot.watermark;
              if (throughSequence > snapshot.watermark || query.afterSequence > throughSequence)
                return yield* new FeatureEvidenceError({ reason: "invalid-input" });
              const prunedThroughSequence = yield* events.prunedThroughSequence;
              if (query.afterSequence < prunedThroughSequence)
                return {
                  items: [],
                  nextSequence: query.afterSequence,
                  throughSequence,
                  prunedThroughSequence,
                  completeness: "resync-required" as const,
                };
              const rows = yield* events.readScopeChanges({
                ...scope,
                afterSequence: query.afterSequence,
                throughSequence,
                limit: query.limit + 1,
              });
              const items = rows.slice(0, query.limit);
              const more = rows.length > query.limit;
              return yield* decodeChanges({
                items,
                nextSequence: more ? items.at(-1)!.sequence : throughSequence,
                throughSequence,
                prunedThroughSequence,
                completeness: more ? "more" : "complete",
              });
            }),
          );
        }),
      });
    },
  });
});

export const layer = Layer.effect(FeatureEvidenceHost, make);
