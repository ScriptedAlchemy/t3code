import {
  EnvironmentId,
  PluginOperationScope,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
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
  FeatureLinkedPullRequest,
  FeatureLinkedPullRequestQuery,
  FeatureProjectEvidence,
  FeatureProjectEvidenceChanges,
  FeatureProjectEvidenceChangesQuery,
} from "@t3tools/plugin-api/feature-evidence";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import {
  legacyThreadPullRequestKey,
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import { freezeDecodedInput } from "./DomainPlanner.ts";

const Cursor = Schema.fromJsonString(
  Schema.Struct({
    scope: PluginOperationScope,
    revision: FeatureEvidencePage.fields.revision,
    kind: FeatureEvidenceQuery.fields.kind,
    runId: Schema.NullOr(RunId),
    activeOnly: Schema.optionalKey(Schema.Literal(true)),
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
const decodeLinkedPullRequestQuery = Schema.decodeUnknownEffect(FeatureLinkedPullRequestQuery);
const decodeLinkedPullRequest = Schema.decodeUnknownEffect(FeatureLinkedPullRequest);
const isEvidenceError = Schema.is(FeatureEvidenceError);
const ProjectCursor = Schema.fromJsonString(
  Schema.Struct({
    environmentId: EnvironmentId,
    projectId: ProjectId,
    workerId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2_048)),
    afterSequence: FeatureEvidenceChangesQuery.fields.afterSequence,
    throughSequence: Schema.NullOr(FeatureEvidenceChangesQuery.fields.afterSequence),
    evidenceVersion: Schema.optionalKey(Schema.Literal("2")),
    coveredAfter: Schema.optionalKey(FeatureEvidenceChangesQuery.fields.afterSequence),
    afterThreadId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  }),
);
const decodeProjectCursor = Schema.decodeUnknownEffect(ProjectCursor);
const decodeProjectCursorText = Schema.decodeUnknownEffect(
  FeatureProjectEvidenceChanges.fields.cursor,
);
const encodeProjectCursor = Schema.encodeEffect(ProjectCursor);
const decodeProjectQuery = Schema.decodeUnknownEffect(FeatureProjectEvidenceChangesQuery);
const decodeProjectChanges = Schema.decodeUnknownEffect(FeatureProjectEvidenceChanges);
const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
const executionKinds = new Set(["node", "subagent", "runtime-request", "provider-thread"]);
const kindsWithoutRun = new Set(["thread", "runtime-request", "provider-thread"]);
const kindsWithoutActiveStatus = new Set(["thread", "message", "turn-item"]);

export const unavailableEvidence = (reason: "undeclared" | "unavailable") => {
  const fail = () => Effect.fail(new FeatureEvidenceError({ reason }));
  return FeatureEvidence.of({
    readWorkspace: Effect.suspend(fail),
    query: fail,
    readRecord: fail,
    readChanges: fail,
    readLinkedPullRequest: fail,
  });
};

export const unavailableProjectEvidence = (reason: "undeclared" | "unavailable") => {
  const fail = () => Effect.fail(new FeatureEvidenceError({ reason }));
  return FeatureProjectEvidence.of({ thread: fail, readChanges: fail, awaitChange: fail });
};

export class FeatureEvidenceHost extends Context.Service<
  FeatureEvidenceHost,
  {
    readonly bind: (input: {
      readonly scope: PluginOperationScope;
      readonly version?: "1" | "2" | "3";
      readonly isCurrent: Effect.Effect<boolean, FeatureEvidenceError>;
    }) => FeatureEvidence["Service"];
    readonly bindProject: (input: {
      readonly projectId: ProjectId;
      readonly workerId: string;
      readonly version?: "1" | "2";
      readonly isCurrent: Effect.Effect<boolean, FeatureEvidenceError>;
      readonly awaitClosed?: Effect.Effect<void>;
    }) => FeatureProjectEvidence["Service"];
  }
>()("t3/plugins/FeatureEvidenceHost") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;
  const pullRequests = yield* Effect.serviceOption(PullRequestService.PullRequestService);

  const bind: FeatureEvidenceHost["Service"]["bind"] = ({
    scope: inputScope,
    isCurrent,
    version = "1",
  }) => {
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
      const sequence = yield* events.scopeRevision({
        ...scope,
        ...(version === "3" ? { includeExecutionInvalidations: true as const } : {}),
      });
      const coveredAfter = version === "3" ? yield* events.executionEvidenceCoveredAfter : 0;
      const watermark = Math.max(pruned, yield* events.latestApplicationSequence);
      return {
        scope,
        // Pruning may remove the scope's last event; the prune mark prevents revisions regressing.
        revision: `core:${Math.max(sequence, pruned, coveredAfter)}`,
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
      readLinkedPullRequest: Effect.fn("FeatureEvidence.readLinkedPullRequest")(function* (input) {
        if (version === "1") return yield* new FeatureEvidenceError({ reason: "undeclared" });
        const query = yield* decodeLinkedPullRequestQuery(input).pipe(
          Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
        );
        const source = yield* read(false, (snapshot) =>
          Effect.gen(function* () {
            const thread = yield* projections.findThread(scope.threadId);
            const link =
              thread === null
                ? undefined
                : visibleThreadPullRequests(threadPullRequestsOf(thread)).find((candidate) =>
                    threadPullRequestKeysEqual(candidate, query.linkKey),
                  );
            if (link === undefined) return yield* new FeatureEvidenceError({ reason: "not-found" });
            return {
              snapshot,
              link,
              linkKey: normalizeThreadPullRequestKey(link),
              revision: Math.max(
                yield* events.prunedThroughSequence,
                yield* events.linkedPullRequestRevision(scope),
              ),
            };
          }),
        );
        if (Option.isNone(pullRequests))
          return yield* new FeatureEvidenceError({ reason: "unavailable" });
        const reference = { ...source.linkKey, projectId: scope.projectId, allowStale: false };
        // Provider I/O must run outside the read-only transaction. The local revision also
        // detects an unlink/move that was reversed while the provider request was in flight.
        const result = yield* Effect.result(
          Effect.gen(function* () {
            switch (query.part) {
              case "detail":
                return {
                  part: "detail" as const,
                  value: yield* pullRequests.value.detail(reference),
                };
              case "activity":
                return {
                  part: "activity" as const,
                  value: yield* pullRequests.value.activity(reference),
                };
              case "checks":
                return {
                  part: "checks" as const,
                  value: yield* pullRequests.value.checks(reference),
                };
            }
          }).pipe(Effect.mapError(() => new FeatureEvidenceError({ reason: "unavailable" }))),
        );
        return yield* read(false, (snapshot) =>
          Effect.gen(function* () {
            const revision = Math.max(
              yield* events.prunedThroughSequence,
              yield* events.linkedPullRequestRevision(scope),
            );
            if (
              revision !== source.revision ||
              snapshot.workspaceRoot !== source.snapshot.workspaceRoot ||
              snapshot.cwd !== source.snapshot.cwd ||
              snapshot.branch !== source.snapshot.branch ||
              snapshot.worktreePath !== source.snapshot.worktreePath
            )
              return yield* new FeatureEvidenceError({ reason: "stale" });
            const thread = yield* projections.findThread(scope.threadId);
            const link =
              thread === null
                ? undefined
                : visibleThreadPullRequests(threadPullRequestsOf(thread)).find((candidate) =>
                    threadPullRequestKeysEqual(candidate, source.linkKey),
                  );
            if (
              link === undefined ||
              link.linkedAt !== source.link.linkedAt ||
              link.url !== source.link.url ||
              link.source !== source.link.source
            )
              return yield* new FeatureEvidenceError({ reason: "stale" });
            if (Result.isFailure(result)) return yield* result.failure;
            const value = result.success;
            if (
              value.part === "detail" &&
              (value.value.projectId !== scope.projectId ||
                value.value.workspaceRoot !== source.snapshot.workspaceRoot ||
                !threadPullRequestKeysEqual(
                  {
                    host: source.linkKey.host,
                    repository: value.value.repository,
                    number: value.value.number,
                  },
                  source.linkKey,
                ) ||
                !threadPullRequestKeysEqual(
                  legacyThreadPullRequestKey(value.value),
                  source.linkKey,
                ))
            )
              return yield* new FeatureEvidenceError({ reason: "internal" });
            return yield* decodeLinkedPullRequest({
              revision: snapshot.revision,
              linkKey: source.linkKey,
              ...value,
            });
          }),
        );
      }),
      query: Effect.fn("FeatureEvidence.query")(function* (input) {
        const query = yield* decodeQuery(input).pipe(
          Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
        );
        if (
          (query.kind === "thread" && version === "1") ||
          (executionKinds.has(query.kind) && version !== "3") ||
          (query.activeOnly === true && version !== "3")
        )
          return yield* new FeatureEvidenceError({ reason: "undeclared" });
        if (
          (kindsWithoutRun.has(query.kind) && query.runId !== undefined) ||
          (kindsWithoutActiveStatus.has(query.kind) && query.activeOnly === true)
        )
          return yield* new FeatureEvidenceError({ reason: "invalid-input" });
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
            cursor.activeOnly !== query.activeOnly ||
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
              ...(query.activeOnly === undefined ? {} : { activeOnly: query.activeOnly }),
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
                    ...(query.activeOnly === undefined ? {} : { activeOnly: query.activeOnly }),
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
        if (
          (query.kind === "thread" && version === "1") ||
          (executionKinds.has(query.kind) && version !== "3")
        )
          return yield* new FeatureEvidenceError({ reason: "undeclared" });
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
            const coveredAfter = version === "3" ? yield* events.executionEvidenceCoveredAfter : 0;
            if (query.afterSequence < Math.max(prunedThroughSequence, coveredAfter))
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
              ...(version === "3" ? { includeExecutionInvalidations: true as const } : {}),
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
  };
  return FeatureEvidenceHost.of({
    bind,
    bindProject: ({
      projectId,
      workerId,
      version = "1",
      isCurrent,
      awaitClosed = Effect.never,
    }) => {
      const current = Effect.gen(function* () {
        if (!(yield* isCurrent)) return yield* new FeatureEvidenceError({ reason: "stale" });
        const project = yield* projects.get(projectId);
        if (Option.isNone(project))
          return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
      }).pipe(
        Effect.mapError((cause) =>
          isEvidenceError(cause) ? cause : new FeatureEvidenceError({ reason: "internal" }),
        ),
      );
      return FeatureProjectEvidence.of({
        awaitChange: Effect.fn("FeatureProjectEvidence.awaitChange")(
          function* (input) {
            const cursor = yield* decodeProjectCursorText(input).pipe(
              Effect.flatMap(decodeProjectCursor),
              Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
            );
            if (
              cursor.environmentId !== environmentId ||
              cursor.projectId !== projectId ||
              cursor.workerId !== workerId ||
              cursor.throughSequence !== null ||
              (version === "1" && cursor.evidenceVersion !== undefined)
            )
              return yield* new FeatureEvidenceError({ reason: "invalid-input" });
            yield* current;
            if (version === "2") {
              const coveredAfter = yield* events.executionEvidenceCoveredAfter;
              if (
                cursor.evidenceVersion !== "2" ||
                cursor.coveredAfter !== coveredAfter ||
                cursor.afterSequence < coveredAfter
              )
                return yield* new FeatureEvidenceError({ reason: "stale" });
            }
            const watermark = Math.max(
              yield* events.latestApplicationSequence,
              yield* events.prunedThroughSequence,
            );
            if (cursor.afterSequence > watermark)
              return yield* new FeatureEvidenceError({ reason: "invalid-input" });
            yield* events
              .awaitApplicationChange(cursor.afterSequence)
              .pipe(
                Effect.raceFirst(
                  awaitClosed.pipe(
                    Effect.andThen(Effect.fail(new FeatureEvidenceError({ reason: "stale" }))),
                  ),
                ),
              );
            yield* current;
          },
          Effect.mapError((cause) =>
            isEvidenceError(cause) ? cause : new FeatureEvidenceError({ reason: "internal" }),
          ),
        ),
        thread: Effect.fn("FeatureProjectEvidence.thread")(function* (input) {
          const threadId = yield* decodeThreadId(input).pipe(
            Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
          );
          yield* current;
          const evidence = bind({
            scope: { environmentId, projectId, threadId },
            isCurrent,
            version: version === "2" ? "3" : "2",
          });
          yield* evidence.readWorkspace;
          return evidence;
        }),
        readChanges: Effect.fn("FeatureProjectEvidence.readChanges")(function* (input) {
          const query = yield* decodeProjectQuery(input).pipe(
            Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
          );
          const cursor =
            query.cursor === undefined
              ? undefined
              : yield* decodeProjectCursor(query.cursor).pipe(
                  Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
                );
          if (
            cursor !== undefined &&
            (cursor.environmentId !== environmentId ||
              cursor.projectId !== projectId ||
              cursor.workerId !== workerId ||
              (version === "1" && cursor.evidenceVersion !== undefined))
          )
            return yield* new FeatureEvidenceError({ reason: "invalid-input" });
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* current;
                const pruned = yield* events.prunedThroughSequence;
                const coveredAfter =
                  version === "2" ? yield* events.executionEvidenceCoveredAfter : 0;
                const watermark = Math.max(pruned, yield* events.latestApplicationSequence);
                const through = cursor?.throughSequence ?? watermark;
                if (through > watermark || (cursor !== undefined && cursor.afterSequence > through))
                  return yield* new FeatureEvidenceError({ reason: "invalid-input" });
                const page =
                  cursor === undefined ||
                  cursor.afterSequence < Math.max(pruned, coveredAfter) ||
                  (version === "2" &&
                    (cursor.evidenceVersion !== "2" || cursor.coveredAfter !== coveredAfter))
                    ? undefined
                    : yield* events.readProjectChanges({
                        projectId,
                        afterSequence: cursor.afterSequence,
                        throughSequence: through,
                        limit: query.limit,
                        ...(version === "2"
                          ? { includeExecutionInvalidations: true as const }
                          : {}),
                        ...(version === "2" && cursor.afterThreadId !== undefined
                          ? { afterThreadId: cursor.afterThreadId }
                          : {}),
                      });
                const resync = page === undefined || page.resync;
                return yield* decodeProjectChanges({
                  items: resync ? [] : page.items,
                  watermark: resync ? watermark : through,
                  completeness: resync ? "resync-required" : page.more ? "more" : "complete",
                  cursor: yield* encodeProjectCursor({
                    environmentId,
                    projectId,
                    workerId,
                    afterSequence: resync ? watermark : page.nextSequence,
                    throughSequence: !resync && page.more ? through : null,
                    ...(version === "2" ? { evidenceVersion: "2" as const, coveredAfter } : {}),
                    ...(version === "2" && !resync && page.nextThreadId !== undefined
                      ? { afterThreadId: page.nextThreadId }
                      : {}),
                  }),
                });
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
        }),
      });
    },
  });
});

export const layer = Layer.effect(FeatureEvidenceHost, make);
