import {
  CommandId,
  ConversationSummary,
  KnowledgeDigest,
  KnowledgeFactSource,
  KnowledgeOrigin,
  KnowledgeScore,
  NonNegativeInt,
  PositiveInt,
  ProjectFactId,
  ProjectFactStatus,
  ProjectKnowledgeDeliveryBudget,
  ProjectKnowledgeDeliveryItem,
  ProjectKnowledgeDeliveryOmission,
  ProjectKnowledgeDeliveryStatus,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { BUILD_MIGRATION_HEAD, migrationManifest } from "../../persistence/Migrations.ts";

/** TraceDecay's fork converter refuses larger captures, so the source refuses them first. */
export const MAX_ADOPTION_EXPORT_BYTES = 262_144;
// Bounds what the export reads before decoding: delivery and summary prose is stored but not exported.
export const MAX_ADOPTION_SOURCE_BYTES = 16 * MAX_ADOPTION_EXPORT_BYTES;

class AdoptionExportError extends Schema.TaggedError<AdoptionExportError>()("AdoptionExportError", {
  reason: Schema.Literals([
    "invalid_identity",
    "unsupported_ledger",
    "missing_project",
    "invalid_record",
    "forgotten_content",
    "reference_mismatch",
    "oversized",
  ]),
}) {
  override get message(): string {
    return `Project adoption export refused (${this.reason}).`;
  }
}

const invalidRecord = () => new AdoptionExportError({ reason: "invalid_record" });
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = (value: unknown) => encodeJsonString(value).pipe(Effect.mapError(invalidRecord));
const strict = { onExcessProperty: "error" } as const;
const nullableText = Schema.NullOr(Schema.String);
const projectRow = { project_id: Schema.String };
const threadedRow = { ...projectRow, thread_id: Schema.String };

const decodeFacts = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...projectRow,
      id: Schema.String,
      status: ProjectFactStatus,
      revision: PositiveInt,
      content: nullableText,
      entities_json: Schema.String,
      tags_json: Schema.String,
      kind: Schema.String,
      trust: Schema.Number,
      retrieval_count: NonNegativeInt,
      created_at: Schema.String,
      updated_at: Schema.String,
      forgotten_at: nullableText,
      sources_json: Schema.String,
      origin_json: Schema.String,
      supersedes_id: nullableText,
      superseded_by_id: nullableText,
      verdict: nullableText,
      verdict_by: nullableText,
      verdict_at: nullableText,
    }),
  ),
  strict,
);
const decodeHistory = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...projectRow,
      sequence: PositiveInt,
      fact_id: Schema.String,
      revision: PositiveInt,
      event: Schema.String,
      actor_json: Schema.String,
      content_digest: nullableText,
      content: nullableText,
      sources_json: Schema.String,
      trust_before: Schema.NullOr(Schema.Number),
      trust_after: Schema.Number,
      helpful: Schema.NullOr(Schema.Literals([0, 1])),
      related_fact_id: nullableText,
      created_at: Schema.String,
      reason: nullableText,
      reviewed_fact_ids_json: Schema.String,
    }),
  ),
  strict,
);
const decodeCommands = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...projectRow,
      command_id: Schema.String,
      fact_id: nullableText,
      request_digest: Schema.String,
      search_json: nullableText,
      created_at: nullableText,
    }),
  ),
  strict,
);
const decodeDeliveries = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...threadedRow,
      attempt_id: Schema.String,
      run_id: Schema.String,
      message_id: Schema.String,
      provider_instance_id: Schema.String,
      status: ProjectKnowledgeDeliveryStatus,
      items_json: Schema.String,
      omissions_json: Schema.String,
      created_at: Schema.String,
      updated_at: Schema.String,
      provider_thread_id: nullableText,
      native_thread_id: nullableText,
      budget_json: nullableText,
    }),
  ),
  strict,
);
const decodeViews = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...threadedRow, fact_id: Schema.String })),
  strict,
);
const decodeSummaries = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...threadedRow,
      summary_id: Schema.String,
      position: Schema.String,
      created_at: Schema.String,
      payload_json: Schema.String,
    }),
  ),
  strict,
);

const decodeLabels = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeSources = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(KnowledgeFactSource)),
  strict,
);
const decodeOrigin = Schema.decodeUnknownEffect(Schema.fromJsonString(KnowledgeOrigin), strict);
const decodeFactIds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ProjectFactId)),
);
const decodeSearch = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      rootRequestId: CommandId,
      queryDigest: KnowledgeDigest,
      ranking: Schema.NullOr(
        Schema.Struct({
          matches: Schema.Array(
            Schema.Struct({ factId: ProjectFactId, revision: PositiveInt, score: KnowledgeScore }),
          ),
          coverage: Schema.Literals(["complete", "partial"]),
        }),
      ),
      positions: Schema.Array(NonNegativeInt),
      nextOffset: Schema.NullOr(NonNegativeInt),
    }),
  ),
  strict,
);
const decodeOmissions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ProjectKnowledgeDeliveryOmission)),
  strict,
);
const decodeBudget = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProjectKnowledgeDeliveryBudget),
  strict,
);

const DeliveryItems = Schema.Array(ProjectKnowledgeDeliveryItem);
const StoredSummary = Schema.Struct({
  ...ConversationSummary.fields,
  _revision: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/))),
});
const decodeItems = Schema.decodeUnknownEffect(DeliveryItems, strict);
const decodeSummary = Schema.decodeUnknownEffect(StoredSummary, strict);
// Keep the original encoded identities and model selection while validating the public types.
const parseItems = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toEncoded(DeliveryItems)),
  strict,
);
const parseSummary = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toEncoded(StoredSummary)),
  strict,
);

type Reference =
  | { readonly kind: "fact" | "command"; readonly id: string }
  | { readonly kind: "thread"; readonly threadId: string }
  | {
      readonly kind: "message" | "run" | "attempt" | "turn_item" | "summary";
      readonly id: string;
      readonly threadId: string;
    };

const recordMessageReferences = (
  references: Reference[],
  source: { readonly messageId: string; readonly threadId: string; readonly runId?: string },
) => {
  references.push({ kind: "message", id: source.messageId, threadId: source.threadId });
  if (source.runId !== undefined) {
    references.push({ kind: "run", id: source.runId, threadId: source.threadId });
  }
};

const recordKnowledgeReferences = (
  references: Reference[],
  sources: ReadonlyArray<KnowledgeFactSource>,
  origin: KnowledgeOrigin,
) => {
  for (const source of sources) {
    if (source.kind === "message") recordMessageReferences(references, source);
  }
  if (origin.kind === "agent-thread") {
    references.push({ kind: "thread", threadId: origin.threadId });
  } else if (origin.kind === "assisted") {
    references.push({ kind: "run", id: origin.runId, threadId: origin.threadId });
  }
};

const hasMismatchedReferences = Effect.fn("ProjectAdoption.hasMismatchedReferences")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  references: ReadonlyArray<Reference>,
) {
  const rows = yield* sql`
    WITH refs AS (
      SELECT value ->> '$.kind' AS kind, value ->> '$.id' AS id, value ->> '$.threadId' AS thread_id
      FROM json_each(${yield* encodeJson(references)})
    )
    SELECT 1
    FROM refs
    LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = refs.thread_id
    LEFT JOIN orchestration_v2_projection_messages AS message
      ON refs.kind = 'message' AND message.message_id = refs.id
    LEFT JOIN orchestration_v2_projection_runs AS run ON refs.kind = 'run' AND run.run_id = refs.id
    LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
      ON refs.kind = 'attempt' AND attempt.attempt_id = refs.id
    LEFT JOIN orchestration_v2_projection_turn_items AS item
      ON refs.kind = 'turn_item' AND item.turn_item_id = refs.id
    LEFT JOIN conversation_summaries AS summary
      ON refs.kind = 'summary' AND summary.summary_id = refs.id
    LEFT JOIN project_knowledge_facts AS fact ON refs.kind = 'fact' AND fact.id = refs.id
    LEFT JOIN project_knowledge_commands AS command
      ON refs.kind = 'command' AND command.command_id = refs.id
    WHERE thread.project_id <> ${projectId}
      OR message.thread_id <> refs.thread_id
      OR run.thread_id <> refs.thread_id
      OR attempt.thread_id <> refs.thread_id
      OR item.thread_id <> refs.thread_id
      OR summary.thread_id <> refs.thread_id
      OR summary.project_id <> ${projectId}
      OR fact.project_id <> ${projectId}
      OR command.project_id <> ${projectId}
    LIMIT 1
  `;
  return rows.length > 0;
});

export const exportAdoption = Effect.fn("ProjectAdoption.export")(function* (input: {
  readonly environmentId: string;
  readonly projectId: string;
}) {
  const { environmentId, projectId } = input;
  if (
    typeof environmentId !== "string" ||
    !environmentId ||
    environmentId.trim() !== environmentId ||
    typeof projectId !== "string" ||
    !projectId ||
    projectId.trim() !== projectId
  ) {
    return yield* new AdoptionExportError({ reason: "invalid_identity" });
  }
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const ledgerExists = yield* sql`
        SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
        if (ledgerExists.length === 0) {
          return yield* new AdoptionExportError({ reason: "unsupported_ledger" });
        }
        const ledger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
        if (
          ledger.length !== migrationManifest.length ||
          migrationManifest.some(
            ([id, name], index) =>
              ledger[index]?.migration_id !== id || ledger[index]?.name !== name,
          )
        ) {
          return yield* new AdoptionExportError({ reason: "unsupported_ledger" });
        }
        const project = yield* sql`
        SELECT 1 FROM projection_projects WHERE project_id = ${projectId} AND deleted_at IS NULL
      `;
        if (project.length !== 1) {
          return yield* new AdoptionExportError({ reason: "missing_project" });
        }
        const [stored] = yield* sql<{ readonly bytes: number }>`
        SELECT
          (SELECT total(length(CAST(json_array(content, entities_json, tags_json, sources_json,
              origin_json) AS BLOB))) FROM project_knowledge_facts WHERE project_id = ${projectId})
          + (SELECT total(length(CAST(json_array(content, sources_json, actor_json, reason,
              reviewed_fact_ids_json) AS BLOB)))
            FROM project_knowledge_fact_history WHERE project_id = ${projectId})
          + (SELECT total(length(CAST(json_array(search_json) AS BLOB)))
            FROM project_knowledge_commands WHERE project_id = ${projectId})
          + (SELECT total(length(CAST(json_array(items_json, omissions_json, budget_json) AS BLOB)))
            FROM project_knowledge_deliveries WHERE project_id = ${projectId})
          + (SELECT total(length(CAST(payload_json AS BLOB)))
            FROM conversation_summaries WHERE project_id = ${projectId}) AS bytes
      `;
        if ((stored?.bytes ?? 0) > MAX_ADOPTION_SOURCE_BYTES) {
          return yield* new AdoptionExportError({ reason: "oversized" });
        }

        const facts = yield* decodeFacts(
          yield* sql`
        SELECT * FROM project_knowledge_facts WHERE project_id = ${projectId} ORDER BY id
      `,
        ).pipe(Effect.mapError(invalidRecord));
        const history = yield* decodeHistory(
          yield* sql`
        SELECT * FROM project_knowledge_fact_history WHERE project_id = ${projectId} ORDER BY sequence
      `,
        ).pipe(Effect.mapError(invalidRecord));
        const commands = yield* decodeCommands(
          yield* sql`
        SELECT * FROM project_knowledge_commands WHERE project_id = ${projectId} ORDER BY command_id
      `,
        ).pipe(Effect.mapError(invalidRecord));
        const deliveryRows = yield* decodeDeliveries(
          yield* sql`
        SELECT * FROM project_knowledge_deliveries WHERE project_id = ${projectId}
        ORDER BY attempt_id, message_id
      `,
        ).pipe(Effect.mapError(invalidRecord));
        const views = yield* decodeViews(
          yield* sql`
        SELECT * FROM project_knowledge_views WHERE project_id = ${projectId} ORDER BY thread_id, fact_id
      `,
        ).pipe(Effect.mapError(invalidRecord));
        const summaryRows = yield* decodeSummaries(
          yield* sql`
        SELECT * FROM conversation_summaries WHERE project_id = ${projectId} ORDER BY summary_id
      `,
        ).pipe(Effect.mapError(invalidRecord));

        const forgotten = new Set(
          facts.filter((row) => row.status === "forgotten").map((row) => row.id),
        );
        for (const row of history) {
          if (row.event === "forgotten") forgotten.add(row.fact_id);
        }
        const references: Reference[] = [];
        for (const row of facts) {
          const sources = yield* decodeSources(row.sources_json).pipe(
            Effect.mapError(invalidRecord),
          );
          const origin = yield* decodeOrigin(row.origin_json).pipe(Effect.mapError(invalidRecord));
          const entities = yield* decodeLabels(row.entities_json).pipe(
            Effect.mapError(invalidRecord),
          );
          const tags = yield* decodeLabels(row.tags_json).pipe(Effect.mapError(invalidRecord));
          if (
            forgotten.has(row.id) &&
            (row.status !== "forgotten" ||
              row.content !== null ||
              sources.length !== 0 ||
              entities.length !== 0 ||
              tags.length !== 0)
          ) {
            return yield* new AdoptionExportError({ reason: "forgotten_content" });
          }
          recordKnowledgeReferences(references, sources, origin);
          for (const id of [row.supersedes_id, row.superseded_by_id]) {
            if (id !== null) references.push({ kind: "fact", id });
          }
        }
        for (const row of history) {
          const sources = yield* decodeSources(row.sources_json).pipe(
            Effect.mapError(invalidRecord),
          );
          const actor = yield* decodeOrigin(row.actor_json).pipe(Effect.mapError(invalidRecord));
          const reviewed = yield* decodeFactIds(row.reviewed_fact_ids_json).pipe(
            Effect.mapError(invalidRecord),
          );
          if (
            (forgotten.has(row.fact_id) && (row.content !== null || sources.length !== 0)) ||
            (row.reason !== null &&
              (forgotten.has(row.fact_id) || reviewed.some((id) => forgotten.has(id))))
          ) {
            return yield* new AdoptionExportError({ reason: "forgotten_content" });
          }
          recordKnowledgeReferences(references, sources, actor);
          references.push({ kind: "fact", id: row.fact_id });
          if (row.related_fact_id !== null)
            references.push({ kind: "fact", id: row.related_fact_id });
          for (const id of reviewed) references.push({ kind: "fact", id });
        }
        for (const row of commands) {
          if (row.fact_id !== null) references.push({ kind: "fact", id: row.fact_id });
          if (row.search_json === null) continue;
          const receipt = yield* decodeSearch(row.search_json).pipe(Effect.mapError(invalidRecord));
          references.push({ kind: "command", id: receipt.rootRequestId });
          for (const match of receipt.ranking?.matches ?? []) {
            references.push({ kind: "fact", id: match.factId });
          }
        }
        for (const row of views) {
          references.push(
            { kind: "thread", threadId: row.thread_id },
            { kind: "fact", id: row.fact_id },
          );
        }

        const deliveries = [];
        for (const row of deliveryRows) {
          const items = yield* parseItems(row.items_json).pipe(Effect.mapError(invalidRecord));
          yield* decodeItems(items).pipe(Effect.mapError(invalidRecord));
          yield* decodeOmissions(row.omissions_json).pipe(Effect.mapError(invalidRecord));
          if (row.budget_json !== null) {
            yield* decodeBudget(row.budget_json).pipe(Effect.mapError(invalidRecord));
          }
          references.push(
            { kind: "attempt", id: row.attempt_id, threadId: row.thread_id },
            { kind: "run", id: row.run_id, threadId: row.thread_id },
            { kind: "message", id: row.message_id, threadId: row.thread_id },
          );
          for (const item of items) {
            if (
              item.context.environmentId !== environmentId ||
              item.context.projectId !== projectId
            ) {
              return yield* new AdoptionExportError({ reason: "invalid_identity" });
            }
            if (
              item.text !== "" &&
              (item.contentRemoved === true ||
                item.context.selections.some(
                  (selection) => selection.kind === "fact" && forgotten.has(selection.factId),
                ))
            ) {
              return yield* new AdoptionExportError({ reason: "forgotten_content" });
            }
            for (const selection of item.context.selections) {
              if (selection.kind === "fact") {
                references.push({ kind: "fact", id: selection.factId });
              } else {
                recordMessageReferences(references, selection);
              }
            }
          }
          deliveries.push({
            ...row,
            items_json: yield* encodeJson(items.map(({ text: _text, ...item }) => item)),
          });
        }

        const summaries = [];
        for (const row of summaryRows) {
          const payload = yield* parseSummary(row.payload_json).pipe(
            Effect.mapError(invalidRecord),
          );
          yield* decodeSummary(payload).pipe(Effect.mapError(invalidRecord));
          if (
            payload.id !== row.summary_id ||
            payload.projectId !== projectId ||
            payload.threadId !== row.thread_id ||
            payload.createdAt !== row.created_at ||
            payload.sources.some((source) => source.threadId !== row.thread_id)
          ) {
            return yield* new AdoptionExportError({ reason: "invalid_identity" });
          }
          for (const source of payload.sources) {
            switch (source.kind) {
              case "message":
                recordMessageReferences(references, source);
                break;
              case "turn_item":
                references.push({
                  kind: "turn_item",
                  id: source.itemId,
                  threadId: source.threadId,
                });
                break;
              case "summary":
                references.push({
                  kind: "summary",
                  id: source.summaryId,
                  threadId: source.threadId,
                });
                break;
            }
          }
          summaries.push({
            ...row,
            payload_json: yield* encodeJson({
              ...payload,
              // Older rows encode a scrub only in the statement text that the export removes.
              ...(payload.statements[0]?.text === "[Source unavailable: removed or changed.]"
                ? { scrubbed: true }
                : {}),
              statements: payload.statements.map(({ citations }) => ({ citations })),
            }),
          });
        }

        if (yield* hasMismatchedReferences(sql, projectId, references)) {
          return yield* new AdoptionExportError({ reason: "reference_mismatch" });
        }
        return {
          format: "t3-project-adoption-v1" as const,
          environmentId,
          projectId,
          facts,
          history,
          commands,
          deliveries,
          views,
          summaries,
        };
      }),
    )
    .pipe(NodeSqliteClient.readOnly);
});

/**
 * Serializes one export for TraceDecay's offline converter. The receipt binds the exact UTF-8
 * text and its six row counts; the operator records it apart from the file before review.
 */
export const captureAdoption = Effect.fn("ProjectAdoption.capture")(function* (input: {
  readonly environmentId: string;
  readonly projectId: string;
}) {
  const snapshot = yield* exportAdoption(input);
  const text = yield* encodeJson(snapshot);
  const utf8 = new TextEncoder().encode(text);
  if (utf8.byteLength > MAX_ADOPTION_EXPORT_BYTES) {
    return yield* new AdoptionExportError({ reason: "oversized" });
  }
  const digest = yield* Digest.Digest;
  return {
    utf8,
    receipt: {
      format: snapshot.format,
      environmentId: snapshot.environmentId,
      projectId: snapshot.projectId,
      migrationHead: BUILD_MIGRATION_HEAD,
      bytes: utf8.byteLength,
      sha256: yield* digest.digestHex(Digest.sha256, utf8),
      counts: {
        facts: snapshot.facts.length,
        history: snapshot.history.length,
        commands: snapshot.commands.length,
        deliveries: snapshot.deliveries.length,
        views: snapshot.views.length,
        summaries: snapshot.summaries.length,
      },
    },
  };
});

/**
 * Writes one capture as a new owner-only file. The bytes land in a private sibling directory and
 * are hard-linked into place, so an existing target is never replaced and a refused or failed
 * write leaves nothing at the target.
 */
export const writeAdoptionCapture = Effect.fn("ProjectAdoption.write")(function* (input: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly output: string;
}) {
  const { utf8, receipt } = yield* captureAdoption(input);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ directory: path.dirname(input.output), prefix: ".t3-adoption-" }),
        (directory) => fs.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: true })),
      );
      const staged = path.join(directory, "export.json");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(staged, { flag: "wx", mode: 0o600 });
          yield* file.writeAll(utf8);
          yield* file.sync;
        }),
      );
      yield* fs.link(staged, input.output).pipe(
        Effect.mapError((error) =>
          error.reason._tag === "AlreadyExists"
            ? PlatformError.systemError({
                ...error.reason,
                pathOrDescriptor: input.output,
                cause: error,
              })
            : error,
        ),
      );
    }),
  );
  return receipt;
});
