// oxlint-disable-next-line effecttsgo/node-builtin-import -- an independent digest checks the receipt.
import * as NodeCrypto from "node:crypto";
import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../../persistence/Migrations.ts";
import {
  MAX_ADOPTION_EXPORT_BYTES,
  MAX_ADOPTION_SOURCE_BYTES,
  captureAdoption,
  exportAdoption,
  writeAdoptionCapture,
} from "./export.ts";

const sqlite = Layer.mergeAll(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  PlatformCrypto.layerDigest,
  NodeServices.layer,
);
const at = "2026-12-11T00:00:00.000Z";
const scope = { environmentId: "environment", projectId: "project" };
const missingThread = 'thread:removed/"quote"';
const digest = "a".repeat(64);
const message = { kind: "message", threadId: missingThread, messageId: "message:source", digest };
const missingSource = JSON.stringify([message]);

const refusal = <A, E extends { readonly reason: unknown }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );
const insertFact = (id: string, content: string, sourcesJson = "[]") =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO project_knowledge_facts
      (id, project_id, status, revision, content, entities_json, tags_json, kind, trust,
        created_at, updated_at, forgotten_at, sources_json, origin_json)
      VALUES (${id}, 'project', 'saved', 1, ${content}, '[]', '[]', 'note', 0.5,
        ${at}, ${at}, NULL, ${sourcesJson}, '{"kind":"user"}')`,
  );

const seedProjects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations();
  yield* sql`INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES ('project', 'Project', '/project', '[]', ${at}, ${at}),
      ('other', 'Other', '/other', '[]', ${at}, ${at})`;
});

it.effect(
  "exports the ordered fork rows with lineage and receipts, removing only derived text",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedProjects;
      yield* sql`INSERT INTO project_knowledge_facts
      (id, project_id, status, revision, content, entities_json, tags_json, kind, trust,
        created_at, updated_at, forgotten_at, sources_json, origin_json,
        supersedes_id, superseded_by_id, verdict, verdict_by, verdict_at)
      VALUES ('b', 'project', 'saved', 4, 'current fact', '[]', '[]', 'decision', 0.5,
          ${at}, ${at}, NULL, ${missingSource}, '{"kind":"user"}', 'a', NULL, 'standing', 'person', ${at}),
        ('a', 'project', 'forgotten', 6, NULL, '[]', '[]', 'note', 0.5,
          ${at}, ${at}, ${at}, '[]', '{"kind":"user"}', NULL, 'b', NULL, NULL, NULL),
        ('foreign', 'other', 'saved', 1, 'foreign fact', '[]', '[]', 'note', 0.5,
          ${at}, ${at}, NULL, '[]', '{"kind":"user"}', NULL, NULL, NULL, NULL, NULL)`;
      yield* sql`INSERT INTO project_knowledge_fact_history
      (sequence, project_id, fact_id, revision, event, actor_json, content_digest, content,
        sources_json, trust_after, helpful, created_at, reason, reviewed_fact_ids_json)
      VALUES (9, 'project', 'a', 6, 'forgotten', '{"kind":"user"}', NULL, NULL,
          '[]', 0.5, NULL, ${at}, NULL, '[]'),
        (5, 'project', 'b', 4, 'feedback', '{"kind":"user"}', ${digest}, 'current fact',
          ${missingSource}, 0.5, 0, ${at}, NULL, '["a","b"]'),
        (3, 'project', 'b', 4, 'baseline', '{"kind":"user"}', NULL, 'historical fact',
          ${missingSource}, 0.5, NULL, ${at}, 'retain this rationale', '["b"]')`;
      const search =
        '{"rootRequestId":"z","queryDigest":"' +
        digest +
        '","ranking":null, "positions":[0],"nextOffset":null}';
      yield* sql`INSERT INTO project_knowledge_commands
      (command_id, project_id, fact_id, request_digest, search_json, created_at)
      VALUES ('z', 'project', NULL, ${digest}, ${search}, ${at}),
        ('a', 'project', 'b', ${digest}, NULL, NULL)`;
      const items = [
        {
          contextId: "one",
          label: "Original context",
          context: { ...scope, selections: [message], maxBytes: 1000 },
          text: "receipt excerpt",
        },
        {
          contextId: "two",
          label: "Scrubbed context",
          context: {
            ...scope,
            selections: [{ kind: "fact", factId: "a", revision: 5 }],
            maxBytes: 1000,
          },
          contentRemoved: true,
          text: "",
        },
      ];
      const itemsJson = JSON.stringify(items);
      yield* sql`INSERT INTO project_knowledge_deliveries
      (attempt_id, run_id, thread_id, message_id, project_id, provider_instance_id, status,
        items_json, omissions_json, created_at, updated_at, native_thread_id)
      VALUES ('attempt', 'run', ${missingThread}, 'z', 'project', 'codex', 'sent',
          ${itemsJson}, '[]', ${at}, ${at}, 'opaque-native-id'),
        ('attempt', 'run', ${missingThread}, 'a', 'project', 'codex', 'failed',
          '[]', '[]', ${at}, ${at}, NULL)`;
      yield* sql`INSERT INTO project_knowledge_views (project_id, thread_id, fact_id)
      VALUES ('project', ${missingThread}, 'b'), ('other', 'foreign-thread', 'foreign')`;
      const leafId = `summary:${"a".repeat(64)}`;
      const parentId = `summary:${"b".repeat(64)}`;
      const source = { ...message, range: { start: 3, end: 8, total: 8 } };
      const secondSource = {
        kind: "turn_item",
        threadId: missingThread,
        itemId: "tool/provider:id",
        digest,
      };
      const leaf = {
        id: leafId,
        projectId: scope.projectId,
        threadId: missingThread,
        createdAt: at,
        sources: [source, secondSource],
        statements: [{ text: "summary prose", citations: ["turn_item:tool/provider:id"] }],
        modelSelection: { provider: "codex", model: "gpt-test", options: null },
        _revision: "c".repeat(32),
      };
      const parent = {
        ...leaf,
        id: parentId,
        sources: [{ kind: "summary", summaryId: leafId, threadId: missingThread }],
        statements: [{ text: "[Source unavailable: removed or changed.]", citations: [leafId] }],
      };
      const leafJson = JSON.stringify(leaf);
      yield* sql`INSERT INTO conversation_summaries
      (summary_id, project_id, thread_id, position, created_at, payload_json)
      VALUES (${parentId}, 'project', ${missingThread}, 'parent-position', ${at}, ${JSON.stringify(parent)}),
        (${leafId}, 'project', ${missingThread}, 'leaf-position', ${at}, ${leafJson})`;

      const snapshot = yield* exportAdoption(scope);
      assert.strictEqual(snapshot.format, "t3-project-adoption-v1");
      assert.strictEqual(snapshot.environmentId, scope.environmentId);
      assert.strictEqual(snapshot.projectId, scope.projectId);
      assert.deepStrictEqual(
        snapshot.facts.map((row) => [row.id, row.supersedes_id, row.superseded_by_id]),
        [
          ["a", null, "b"],
          ["b", "a", null],
        ],
      );
      assert.strictEqual(snapshot.facts[1]?.verdict_by, "person");
      assert.strictEqual(snapshot.facts[1]?.sources_json, missingSource);
      assert.deepStrictEqual(
        snapshot.history.map((row) => [
          row.sequence,
          row.revision,
          row.event,
          row.helpful,
          row.reason,
        ]),
        [
          [3, 4, "baseline", null, "retain this rationale"],
          [5, 4, "feedback", 0, null],
          [9, 6, "forgotten", null, null],
        ],
      );
      assert.strictEqual(snapshot.history[1]?.reviewed_fact_ids_json, '["a","b"]');
      assert.deepStrictEqual(
        snapshot.commands.map((row) => [row.command_id, row.search_json]),
        [
          ["a", null],
          ["z", search],
        ],
      );
      assert.deepStrictEqual(snapshot.views, [
        { project_id: "project", thread_id: missingThread, fact_id: "b" },
      ]);
      assert.deepStrictEqual(
        snapshot.deliveries.map((row) => [row.message_id, row.native_thread_id]),
        [
          ["a", null],
          ["z", "opaque-native-id"],
        ],
      );
      assert.deepStrictEqual(
        JSON.parse(snapshot.deliveries[1]!.items_json),
        items.map(({ text: _text, ...item }) => item),
      );
      assert.deepStrictEqual(
        snapshot.summaries.map((row) => [row.summary_id, row.position]),
        [
          [leafId, "leaf-position"],
          [parentId, "parent-position"],
        ],
      );
      assert.deepStrictEqual(JSON.parse(snapshot.summaries[0]!.payload_json), {
        ...leaf,
        statements: [{ citations: ["turn_item:tool/provider:id"] }],
      });
      assert.deepStrictEqual(JSON.parse(snapshot.summaries[1]!.payload_json), {
        ...parent,
        scrubbed: true,
        statements: [{ citations: [leafId] }],
      });
      assert.deepStrictEqual(yield* exportAdoption(scope), snapshot);
      const [delivery] = yield* sql<{ items_json: string }>`
        SELECT items_json FROM project_knowledge_deliveries WHERE message_id = 'z'
      `;
      const [summary] = yield* sql<{ payload_json: string }>`
        SELECT payload_json FROM conversation_summaries WHERE summary_id = ${leafId}
      `;
      assert.strictEqual(delivery?.items_json, itemsJson);
      assert.strictEqual(summary?.payload_json, leafJson);
    }).pipe(Effect.provide(sqlite)),
);

it.effect("refuses incomplete or mismatched ledgers and absent projects", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reason = (projectId: string) =>
      exportAdoption({ ...scope, projectId }).pipe(
        Effect.flip,
        Effect.map((error) => (error._tag === "AdoptionExportError" ? error.reason : error._tag)),
      );
    assert.strictEqual(yield* reason("project"), "unsupported_ledger");
    yield* seedProjects;
    assert.strictEqual(yield* reason("missing"), "missing_project");
    yield* sql`UPDATE effect_sql_migrations SET name = 'ShellStopRequestIndex' WHERE migration_id = 68`;
    assert.strictEqual(yield* reason("project"), "unsupported_ledger");
    const [receipt] = yield* sql<{ name: string }>`
      SELECT name FROM effect_sql_migrations WHERE migration_id = 68
    `;
    assert.strictEqual(receipt?.name, "ShellStopRequestIndex");
    yield* sql`UPDATE effect_sql_migrations SET name = 'ProjectKnowledge' WHERE migration_id = 68`;
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
      SELECT MAX(migration_id) + 1, 'UnknownFutureMigration' FROM effect_sql_migrations`;
    assert.strictEqual(yield* reason("project"), "unsupported_ledger");
    yield* sql`DELETE FROM effect_sql_migrations WHERE name = 'UnknownFutureMigration'`;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 1`;
    assert.strictEqual(yield* reason("project"), "unsupported_ledger");
  }).pipe(Effect.provide(sqlite)),
);

it.effect("refuses foreign evidence identities and residual forgotten content", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedProjects;
    const reason = exportAdoption(scope).pipe(
      Effect.flip,
      Effect.map((error) => (error._tag === "AdoptionExportError" ? error.reason : error._tag)),
    );
    yield* sql`INSERT INTO project_knowledge_facts
      (id, project_id, status, revision, content, entities_json, tags_json, kind, trust,
        created_at, updated_at, forgotten_at, sources_json, origin_json)
      VALUES ('saved', 'project', 'saved', 1, 'remember', '[]', '[]', 'note', 0.5,
          ${at}, ${at}, NULL, ${missingSource}, '{"kind":"user"}'),
        ('forgotten', 'project', 'forgotten', 2, NULL, '[]', '[]', 'note', 0.5,
          ${at}, ${at}, ${at}, '[]', '{"kind":"user"}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json)
      VALUES (${missingThread}, 'other', 'Other', 'codex', 'full-access', 'default', ${at}, ${at}, '{}')`;
    assert.strictEqual(yield* reason, "reference_mismatch");
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${missingThread}`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('message:source', 'foreign-thread', 'user', 0, ${at}, ${at}, '{}')`;
    assert.strictEqual(yield* reason, "reference_mismatch");
    yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'message:source'`;
    yield* sql`INSERT INTO project_knowledge_fact_history
      (project_id, fact_id, revision, event, actor_json, sources_json, trust_after,
        created_at, reason, reviewed_fact_ids_json)
      VALUES ('project', 'saved', 1, 'curated', '{"kind":"curator"}',
        '[]', 0.5, ${at}, 'quotes a forgotten fact', '["forgotten","saved"]')`;
    assert.strictEqual(yield* reason, "forgotten_content");
    yield* sql`UPDATE project_knowledge_fact_history SET reason = NULL`;
    const items = JSON.stringify([
      {
        contextId: "stale-receipt",
        label: "Stale receipt",
        context: {
          ...scope,
          selections: [{ kind: "fact", factId: "forgotten", revision: 1 }],
          maxBytes: 100,
        },
        text: "retained forgotten excerpt",
        contentRemoved: true,
      },
    ]);
    yield* sql`INSERT INTO project_knowledge_deliveries
      (attempt_id, run_id, thread_id, message_id, project_id, provider_instance_id, status,
        items_json, omissions_json, created_at, updated_at)
      VALUES ('attempt', 'run', ${missingThread}, 'message', 'project', 'codex', 'sent',
        ${items}, '[]', ${at}, ${at})`;
    assert.strictEqual(yield* reason, "forgotten_content");
    yield* sql`UPDATE project_knowledge_deliveries
      SET items_json = json_set(items_json, '$[0].text', '', '$[0].context.environmentId', 'other')`;
    assert.strictEqual(yield* reason, "invalid_identity");
  }).pipe(Effect.provide(sqlite)),
);

it.effect("binds the capture receipt to the exact bytes and bounds them in UTF-8", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedProjects;
    yield* insertFact("fact", "remember");
    const { utf8, receipt } = yield* captureAdoption(scope);
    const text = new TextDecoder().decode(utf8);
    assert.deepStrictEqual(JSON.parse(text), yield* exportAdoption(scope));
    assert.strictEqual(receipt.bytes, utf8.byteLength);
    assert.strictEqual(receipt.sha256, NodeCrypto.createHash("sha256").update(utf8).digest("hex"));
    assert.deepStrictEqual(receipt.counts, {
      facts: 1,
      history: 0,
      commands: 0,
      deliveries: 0,
      views: 0,
      summaries: 0,
    });
    assert.deepStrictEqual((yield* captureAdoption(scope)).utf8, utf8);

    // Fewer characters than the bound, more UTF-8 bytes.
    yield* insertFact("large", "é".repeat(MAX_ADOPTION_EXPORT_BYTES / 2 + 1));
    assert.isAbove((yield* exportAdoption(scope)).facts.length, 1);
    assert.strictEqual(yield* refusal(captureAdoption(scope)), "oversized");

    // Stored bytes over the read bound refuse before any row is decoded.
    yield* sql`UPDATE project_knowledge_facts SET content = ${"€".repeat(MAX_ADOPTION_SOURCE_BYTES / 3 + 1)}
      WHERE id = 'large'`;
    assert.strictEqual(yield* refusal(exportAdoption(scope)), "oversized");
  }).pipe(Effect.provide(sqlite)),
);

it.effect("writes a new owner-only file and leaves nothing behind when refused", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const output = (yield* Path.Path).join(directory, "export.json");
      const write = writeAdoptionCapture({ ...scope, output });
      const listing = fs.readDirectory(directory);
      yield* seedProjects;

      yield* insertFact("saved", "remember", missingSource);
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json)
        VALUES (${missingThread}, 'other', 'Other', 'codex', 'full-access', 'default', ${at}, ${at}, '{}')`;
      assert.strictEqual(yield* refusal(write), "reference_mismatch");
      assert.deepStrictEqual(yield* listing, []);
      yield* sql`DELETE FROM orchestration_v2_projection_threads`;

      yield* sql`INSERT INTO project_knowledge_fact_history
        (project_id, fact_id, revision, event, actor_json, content, sources_json, trust_after,
          created_at, reviewed_fact_ids_json)
        VALUES ('project', 'saved', 2, 'forgotten', '{"kind":"user"}', 'retained', '[]', 0.5,
          ${at}, '[]')`;
      assert.strictEqual(yield* refusal(write), "forgotten_content");
      assert.deepStrictEqual(yield* listing, []);
      yield* sql`DELETE FROM project_knowledge_fact_history`;

      yield* insertFact("large", "é".repeat(MAX_ADOPTION_EXPORT_BYTES / 2 + 1));
      assert.strictEqual(yield* refusal(write), "oversized");
      assert.deepStrictEqual(yield* listing, []);
      yield* sql`DELETE FROM project_knowledge_facts WHERE id = 'large'`;

      const receipt = yield* write;
      const bytes = yield* fs.readFile(output);
      assert.strictEqual(
        receipt.sha256,
        NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
      );
      assert.strictEqual((yield* fs.stat(output)).mode & 0o777, 0o600);
      assert.deepStrictEqual(yield* listing, ["export.json"]);

      yield* fs.writeFileString(output, "kept");
      const clobber = yield* Effect.flip(write);
      assert.ok(clobber._tag === "PlatformError" && clobber.reason._tag === "AlreadyExists");
      assert.strictEqual(clobber.reason.pathOrDescriptor, output);
      assert.strictEqual(yield* fs.readFileString(output), "kept");
      assert.deepStrictEqual(yield* listing, ["export.json"]);
    }),
  ).pipe(Effect.provide(sqlite)),
);
