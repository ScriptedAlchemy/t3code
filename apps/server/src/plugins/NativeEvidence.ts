import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { PluginOperationJson, type PluginReadScope } from "@t3tools/contracts/plugins";
import type { FeatureOperation } from "@t3tools/plugin-api/feature";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  ProjectStorageObservation,
  type ProjectStorageSource,
} from "./FeatureProjectStorageStore.ts";
import type { FeaturePrincipal, FeatureRuntime } from "./FeatureRuntime.ts";

export type EvidenceRuntime = Pick<FeatureRuntime["Service"], "catalog" | "invoke">;
const json = Schema.decodeUnknownEffect(PluginOperationJson);

const encodeReads = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        contributor: Schema.String,
        pluginId: Schema.String,
        projectId: Schema.String,
        collectionId: Schema.String,
        revision: Schema.Int,
      }),
    ),
  ),
);

interface Contributor {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly generation: string;
  readonly reads: ReadonlyArray<ProjectStorageSource>;
}

const active = (runtime: EvidenceRuntime, source: Contributor) =>
  runtime.catalog.some(
    (entry) =>
      entry.available &&
      entry.pluginId === source.pluginId &&
      entry.releaseId === source.releaseId &&
      entry.generation === source.generation,
  );

/** Recheck the collections that supplied consent and citations after the host verifies the text. */
export const currentContributors = Effect.fn("NativeEvidence.currentContributors")(function* (
  runtime: EvidenceRuntime,
  replies: readonly Contributor[],
  sql: SqlClient.SqlClient,
  current: Effect.Effect<boolean> = Effect.succeed(true),
): Effect.fn.Return<Set<string>> {
  if (!replies.length || !(yield* current)) return new Set<string>();
  const reads = replies.flatMap(({ pluginId, reads }) =>
    reads.map((source) => ({ ...source, contributor: pluginId })),
  );
  const stale = new Set<string>();
  if (reads.length) {
    const encoded = yield* encodeReads(reads).pipe(Effect.orElseSucceed(() => undefined));
    if (encoded === undefined) return new Set<string>();
    const changed = yield* sql<{ contributor: string }>`
      SELECT DISTINCT json_extract(r.value, '$.contributor') AS contributor
      FROM json_each(${encoded}) r
      LEFT JOIN projection_projects p ON p.project_id = json_extract(r.value, '$.projectId')
      LEFT JOIN plugin_project_collections c ON c.project_id = p.project_id
        AND c.plugin_id = json_extract(r.value, '$.pluginId')
        AND c.collection_id = json_extract(r.value, '$.collectionId')
      WHERE p.project_id IS NULL OR p.archived_at IS NOT NULL OR p.deleted_at IS NOT NULL
        OR coalesce(c.revision, 0) <> json_extract(r.value, '$.revision')
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => undefined),
    );
    if (!changed) return new Set<string>();
    for (const row of changed) stale.add(row.contributor);
  }
  return new Set(
    replies.filter((r) => !stale.has(r.pluginId) && active(runtime, r)).map((r) => r.pluginId),
  );
});

/** The native service fixes the operation and scope. No agent-supplied operation names or grants. */
export const contributions = Effect.fn("NativeEvidence.contributions")(function* <I, O, E>(
  runtime: EvidenceRuntime | undefined,
  operation: FeatureOperation<I, O, E>,
  scope: PluginReadScope,
  input: I,
  principal: FeaturePrincipal,
  current = Effect.succeed(true),
  selected?: string,
) {
  if (
    !runtime ||
    !principal.scopes.includes(AuthOrchestrationReadScope) ||
    (operation.requiresCheckout && !principal.scopes.includes(AuthFilesystemReadScope)) ||
    (scope.type ?? "thread") !== operation.scope
  )
    return [];
  const sources = runtime.catalog.flatMap(
    ({ pluginId, releaseId, generation, available, operations }) =>
      available &&
      generation &&
      (selected === undefined || pluginId === selected) &&
      operations.some(
        ({ localId, access, version, scope }) =>
          localId === operation.localId &&
          access === "read" &&
          version === operation.version &&
          scope === operation.scope,
      )
        ? [{ pluginId, releaseId, generation }]
        : [],
  );
  if (!sources.length || !(yield* current)) return [];
  const decode = Schema.decodeUnknownEffect(operation.output);
  const replies = yield* Effect.forEach(
    sources.slice(0, 4),
    (source) =>
      Effect.gen(function* () {
        const requestId = SecureRandom.uuidV4Unsafe();
        const reads = new Map<string, ProjectStorageSource>();
        const { value, requestId: returned } = yield* runtime
          .invoke(
            {
              ...source,
              operationId: operation.localId,
              operationVersion: operation.version,
              requestId,
              scope,
              input: yield* json(input),
              deadlineMs: operation.requiresCheckout ? 1500 : 250,
            },
            principal,
          )
          .pipe(
            Effect.provideService(ProjectStorageObservation, {
              // A setting changed and then restored still invalidates the original read.
              record: (read) => {
                const key = JSON.stringify([read.pluginId, read.collectionId, read.projectId]);
                if (!reads.has(key)) reads.set(key, read);
              },
            }),
          );
        if (returned !== requestId) return [];
        return [{ ...source, reads: [...reads.values()], value: yield* decode(value) }];
      }).pipe(Effect.orElseSucceed(() => [])),
    { concurrency: 4 },
  );
  if (!(yield* current)) return [];
  return replies.flat().filter((source) => active(runtime, source));
});
