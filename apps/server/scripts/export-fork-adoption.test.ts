import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { JAVASCRIPT_TRIM_WHITESPACE } from "../src/orchestration-v2/deferredCommandMessage.ts";
import { federationEntries, federationTable } from "../src/persistence/FederationMigrations.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import { exportForkAdoption } from "./export-fork-adoption.ts";

const services = Layer.merge(NodeServices.layer, Digest.layerWebCrypto);
const reviewedCaptureSha256 = "ce4e25237adeb3554341b3ce0926892764cf3d87015fa07378be58d0ebd65910";
const largeCaptureSha256 = "5e981c787933e569124797164aae681a041bc48f05b1c241c42ac381d1eb5875";
const requestDigest = "1f58b9145b24d108d7ac38887338b3ea3229833b9c1e418250343f907bfd1047";
const timestamp = "2026-12-10T11:00:00.000Z";
const message = {
  kind: "message",
  threadId: "thread",
  messageId: "message",
  digest: "f791423ca5196b623e73390a1faedb168faa8b854c96cb3fd8e26cfbe14ef76e",
};
const sources = [
  { ...message, range: { start: 0, end: 8, total: 13 } },
  { ...message, range: { start: 8, end: 13, total: 13 } },
];
const citations = sources.map(
  ({ range }) =>
    `range:${JSON.stringify(["message", "message", range.start, range.end, range.total])}`,
);
const summary = {
  id: `summary:${"a".repeat(64)}`,
  projectId: "project",
  threadId: "thread",
  createdAt: timestamp,
  sources,
  statements: [{ text: "Private summary prose", citations }],
  modelSelection: { instanceId: "codex", model: "fixture" },
  _revision: "1234567890abcdef1234567890abcdef",
};

const fixture = Effect.fn("forkAdoptionFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const database = path.join(root, "fork #1.sqlite");
  const input = {
    database,
    output: path.join(root, "capture.json"),
    sourceCommit: "9f2b4fa64bfb7222973145fb1f636056766c34d0",
    sourceEnvironment: "fork",
    targetEnvironment: "clean",
    project: "project",
    revision: 7,
  };
  const layer = NodeSqliteClient.layer({ filename: database });
  yield* Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 159 });
    const sql = yield* SqlClient.SqlClient;
    // Migration 153 calls today's trigger builder. The reviewed forks predate migration 204,
    // when the thread search triggers still ran on every update.
    for (const action of ["exclude", "include"]) {
      const name = `orchestration_v2_message_search_thread_${action}`;
      const [trigger] = yield* sql<{ sql: string }>`
        SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ${name}
      `;
      assert.isDefined(trigger);
      yield* sql`DROP TRIGGER ${sql(name)}`;
      yield* sql.unsafe(
        trigger.sql.replace(
          "AFTER UPDATE OF deleted_at, archived_at, payload_json ON",
          "AFTER UPDATE ON",
        ),
      );
    }
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES ('project', 'Same', '/first', '[]', 'now', 'now'),
             ('other', 'Same', '/second', '[]', 'now', 'now')`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
       interaction_mode, created_at, updated_at, payload_json)
      VALUES ('thread', 'project', 'Same', 'codex', 'codex', 'full-access', 'default', 'now', 'now',
              '{"id":"thread","projectId":"project"}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text)
      VALUES ('message', 'thread', 'user', 0, 'now', 'now',
              '{"id":"message","threadId":"thread","text":"first 🧪 last"}', 'first 🧪 last')`;
    yield* sql`INSERT INTO project_knowledge_facts
      (id, project_id, status, revision, content, entities_json, tags_json, kind, trust,
       created_at, updated_at, sources_json, origin_json, forgotten_at)
      VALUES ('fact', 'project', 'saved', 3, 'Decision', '[]', '[]', 'decision', 1,
              'now', 'now', ${JSON.stringify([message])}, '{"kind":"user"}', NULL),
             ('gone', 'project', 'forgotten', 2, NULL, '[]', '[]', 'note', 0,
              'now', 'now', '[]', '{"kind":"user"}', 'now'),
             ('foreign', 'other', 'saved', 1, 'Private fact', '[]', '[]', 'note', 1,
              'now', 'now', '[]', '{"kind":"user"}', NULL)`;
    yield* sql`INSERT INTO project_knowledge_fact_history
      (project_id, fact_id, revision, event, actor_json, content, sources_json, trust_after, created_at)
      SELECT project_id, id, revision, 'baseline', origin_json, content, sources_json, trust, updated_at
      FROM project_knowledge_facts ORDER BY id`;
    yield* sql`INSERT INTO project_knowledge_commands (project_id, command_id, fact_id, request_digest)
      VALUES ('project', 'edit', 'fact', ${requestDigest})`;
    yield* sql`INSERT INTO project_knowledge_views VALUES ('project','thread','fact')`;
    const items = [
      {
        contextId: "context",
        label: "source",
        text: "Private delivery excerpt",
        context: {
          environmentId: "fork",
          projectId: "project",
          maxBytes: 1024,
          selections: [message],
        },
      },
    ];
    yield* sql`INSERT INTO project_knowledge_deliveries
      (attempt_id, run_id, thread_id, message_id, project_id, provider_instance_id, status,
       items_json, omissions_json, created_at, updated_at)
      VALUES ('attempt','run','thread','message','project','codex','sent',
              ${JSON.stringify(items)},'[]','now','now')`;
    yield* sql`INSERT INTO conversation_summaries
      (summary_id, project_id, thread_id, position, created_at, payload_json)
      VALUES (${summary.id},'project','thread',${timestamp + "\x01message:message\x01000000000000\x0199"},
              ${timestamp}, ${JSON.stringify(summary)})`;
  }).pipe(Effect.provide(layer));
  return { input, layer, fs };
});

it.effect(
  "captures the exact six sets without disclosing excerpts, changing the fork or replacing output",
  () =>
    Effect.gen(function* () {
      const { input, fs } = yield* fixture();
      const original = yield* fs.readFile(input.database);
      const receipt = yield* exportForkAdoption(input);
      const json = yield* fs.readFileString(input.output);
      assert.equal(receipt.sha256, reviewedCaptureSha256);
      assert.deepEqual(receipt, {
        source: { environmentId: "fork", projectId: "project" },
        target: { environmentId: "clean", projectId: "project" },
        revision: 7,
        sha256: yield* (yield* Digest.Digest).digestHex(
          Digest.sha256,
          new TextEncoder().encode(json),
        ),
        counts: { facts: 2, history: 2, commands: 1, deliveries: 1, views: 1, summaries: 1 },
      });
      assert.notMatch(json, /Private|first 🧪 last/);
      const snapshot = JSON.parse(json);
      assert.equal(snapshot.format, "t3-project-adoption-v1");
      assert.equal(snapshot.facts[1].content, null);
      assert.equal(snapshot.commands[0].request_digest, requestDigest);
      assert.deepEqual(JSON.parse(snapshot.summaries[0].payload_json), {
        ...summary,
        statements: [{ citations }],
      });
      assert.deepEqual(JSON.parse(snapshot.deliveries[0].items_json)[0].context.selections, [
        message,
      ]);
      yield* Effect.flip(exportForkAdoption({ ...input, project: "other" }));
      assert.equal(yield* fs.readFileString(input.output), json);
      const retry = { ...input, output: input.output + ".retry.json" };
      assert.deepEqual(yield* exportForkAdoption(retry), receipt);
      assert.deepEqual(yield* fs.readFile(input.database), original);
      assert.isFalse(yield* fs.exists(input.database + "-wal"));
    }).pipe(Effect.provide(services)),
);

it.effect("exports a valid project above the old 256 KiB capture limit with a stable receipt", () =>
  Effect.gen(function* () {
    const { input, fs, layer } = yield* fixture();
    const change = (statement: string) =>
      SqlClient.SqlClient.use((sql) => sql.unsafe(statement)).pipe(Effect.provide(layer));
    const bulkContent = "Valid retained adoption evidence for the offline project export. ".repeat(
      2,
    );
    yield* change(`WITH RECURSIVE numbers(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM numbers WHERE value < 1500
      )
      INSERT INTO project_knowledge_facts
        (id, project_id, status, revision, content, entities_json, tags_json, kind, trust,
         created_at, updated_at, sources_json, origin_json)
      SELECT 'bulk-' || value, 'project', 'saved', 1, '${bulkContent}', '[]', '[]', 'note', 1,
             'now', 'now', '[]', '{"kind":"user"}'
      FROM numbers`);
    yield* change(`WITH RECURSIVE numbers(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM numbers WHERE value < 1500
      )
      INSERT INTO project_knowledge_fact_history
        (project_id, fact_id, revision, event, actor_json, content, sources_json, trust_after,
         created_at)
      SELECT 'project', 'bulk-' || value, 1, 'baseline', '{"kind":"user"}',
             '${bulkContent}', '[]', 1, 'now'
      FROM numbers`);

    const receipt = yield* exportForkAdoption(input);
    const json = yield* fs.readFileString(input.output);
    assert.isAbove(Buffer.byteLength(json), 262_144);
    assert.isAtMost(Buffer.byteLength(json), 67_108_864);
    assert.equal(receipt.sha256, largeCaptureSha256);
    assert.equal(
      receipt.sha256,
      yield* (yield* Digest.Digest).digestHex(Digest.sha256, new TextEncoder().encode(json)),
    );
    assert.deepEqual(receipt, {
      source: { environmentId: "fork", projectId: "project" },
      target: { environmentId: "clean", projectId: "project" },
      revision: 7,
      sha256: largeCaptureSha256,
      counts: { facts: 1502, history: 1502, commands: 1, deliveries: 1, views: 1, summaries: 1 },
    });

    const snapshot = JSON.parse(json);
    assert.equal(snapshot.format, "t3-project-adoption-v1");
    assert.equal(snapshot.projectId, "project");
    assert.notInclude(json, '"project_id":"other"');
    assert.notInclude(json, '"projectId":"other"');
    assert.notMatch(json, /Private|summary prose/i);
    assert.deepEqual(JSON.parse(snapshot.summaries[0].payload_json).statements, [{ citations }]);
    assert.deepEqual(JSON.parse(snapshot.deliveries[0].items_json)[0].context.selections, [
      message,
    ]);

    const retry = { ...input, output: input.output + ".retry.json" };
    assert.deepEqual(yield* exportForkAdoption(retry), receipt);
    assert.equal(yield* fs.readFileString(retry.output), json);
  }).pipe(Effect.provide(services)),
);

it.effect(
  "keeps the reviewed capture identical across federation upgrades and requires both histories",
  () =>
    Effect.gen(function* () {
      const { input, fs, layer } = yield* fixture();
      const through157 = [
        "831d177bb14e742d355c10727a2d9efe43c54286",
        "3f551820a0e6bf1a2b34ab8f96241fccff5fa32b",
        "f5756dadd589deab5ee6422b9b7ecea91de496c6",
        "c21c66557f50829c4da1bfc79f03c32a365c880f",
      ];
      const through158 = ["54831c7a768c46c92e1764487b6fb6be0c63f62f"];
      const through159 = ["218dd4e7601df09ce3a5373b0ea5a4f182aab2ef"];
      const change = (statement: string) =>
        SqlClient.SqlClient.use((sql) => sql.unsafe(statement)).pipe(Effect.provide(layer));
      const upgrade = (last: number) =>
        Migrator.make({})({
          table: federationTable,
          loader: Effect.succeed(
            federationEntries
              .filter(([id]) => id <= last)
              .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
          ),
        }).pipe(Effect.provide(layer));
      const accept = Effect.fnUntraced(function* (commits: ReadonlyArray<string>) {
        const before = yield* fs.readFile(input.database);
        for (const sourceCommit of commits) {
          const receipt = yield* exportForkAdoption({ ...input, sourceCommit });
          assert.equal(receipt.sha256, reviewedCaptureSha256, sourceCommit);
          yield* fs.remove(input.output);
        }
        assert.deepEqual(yield* fs.readFile(input.database), before);
      });
      const refuse = Effect.fnUntraced(function* (commits: ReadonlyArray<string>) {
        for (const sourceCommit of commits) {
          const failure = yield* Effect.flip(exportForkAdoption({ ...input, sourceCommit }));
          assert.equal(
            failure._tag === "ForkExportError" && failure.reason,
            "unsupported-fork",
            sourceCommit,
          );
          assert.isFalse(yield* fs.exists(input.output));
        }
      });
      const index = "orchestration_v2_projection_messages_deferred_command_idx";
      const useIndex = Effect.fnUntraced(function* (statement: string) {
        yield* change(`DROP INDEX ${index}`);
        yield* change(statement);
      });
      const oldIndex = `CREATE INDEX ${index}
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE role = 'user' AND trim(json_extract(payload_json, '$.text'), '${JAVASCRIPT_TRIM_WHITESPACE}') GLOB '/*'
  `;

      yield* refuse([...through157, ...through158, ...through159]);
      // The captured builds stop here even after the host adds more migrations.
      yield* runMigrations({ toMigrationInclusive: 173 }).pipe(Effect.provide(layer));
      // The reviewed builds used migration 163 before its two JSON expressions were removed.
      yield* change("DROP INDEX orchestration_v2_projection_turn_items_fold_run_idx");
      yield* change(`CREATE INDEX orchestration_v2_projection_turn_items_fold_run_idx
    ON orchestration_v2_projection_turn_items(
      run_id, ordinal, turn_item_id, thread_id, type, status, node_id, parent_item_id,
      inline_work_output,
      CASE WHEN type = 'dynamic_tool' AND json_valid(payload_json) THEN json_extract(payload_json, '$.toolName') END,
      CASE WHEN type = 'command_execution' AND json_valid(payload_json) THEN json_extract(payload_json, '$.input') = 'Preparing workspace' END
    )
    WHERE inline_work_output >= 0
  `);
      const [fresh] = yield* SqlClient.SqlClient.use(
        (sql) => sql<{ sql: string }>`SELECT sql FROM sqlite_schema WHERE name = ${index}`,
      ).pipe(Effect.provide(layer));
      assert.isDefined(fresh);
      yield* upgrade(157);
      yield* accept(through157);
      yield* refuse(through158);
      yield* useIndex(oldIndex);
      yield* accept(through157);
      yield* refuse(through158);

      yield* upgrade(158);
      yield* accept(through158);
      yield* refuse(through157);
      yield* useIndex(fresh.sql);
      yield* accept(through158);
      yield* refuse([...through157, ...through159]);

      const exceptions = "plugin_thread_policy_stop_exceptions";
      const [table] = yield* SqlClient.SqlClient.use(
        (sql) => sql<{ sql: string }>`SELECT sql FROM sqlite_schema WHERE name = ${exceptions}`,
      ).pipe(Effect.provide(layer));
      assert.isDefined(table);
      for (const [corrupt, restore] of [
        [`CREATE INDEX unknown_idx ON ${exceptions}(run_ordinal)`, "DROP INDEX unknown_idx"],
        [
          "UPDATE federation_sql_migrations SET name = 'Unknown' WHERE migration_id = 158",
          "UPDATE federation_sql_migrations SET name = 'ThreadPolicyStopExceptions' WHERE migration_id = 158",
        ],
        [
          "INSERT INTO federation_sql_migrations (migration_id, name) VALUES (777, 'Unknown')",
          "DELETE FROM federation_sql_migrations WHERE migration_id = 777",
        ],
        [
          "DELETE FROM federation_sql_migrations WHERE migration_id = 158",
          "INSERT INTO federation_sql_migrations (migration_id, name) VALUES (158, 'ThreadPolicyStopExceptions')",
        ],
        [`DROP TABLE ${exceptions}`, table.sql],
      ] as const) {
        yield* change(corrupt);
        yield* refuse([...through157, ...through158]);
        yield* change(restore);
        yield* accept(through158);
      }

      yield* upgrade(159);
      yield* refuse(through159);
      yield* change(`CREATE TABLE mcp_agent_requests (
    request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, accepted_at TEXT NOT NULL,
    outcome TEXT NOT NULL
  )`);
      yield* accept(through159);
      yield* refuse([...through157, ...through158]);
      yield* useIndex(oldIndex);
      yield* accept(through159);
      yield* change(
        "UPDATE federation_sql_migrations SET name = 'Unknown' WHERE migration_id = 159",
      );
      yield* refuse(through159);
    }).pipe(Effect.provide(services)),
);

it.effect(
  "refuses mixed histories, wrong scope and unsanitized or incomplete rows before publication",
  () =>
    Effect.gen(function* () {
      const { input, fs, layer } = yield* fixture();
      const change = (statement: string) =>
        SqlClient.SqlClient.use((sql) => sql.unsafe(statement)).pipe(Effect.provide(layer));
      for (const invalid of [
        { sourceCommit: "be71292aff5bb31f6568aa6056517565532713b9" },
        { sourceCommit: "f43faaadad01125a4b1466add2f7025c2d688ef9" },
        { project: "missing" },
        { targetEnvironment: "fork" },
        { sourceEnvironment: "other" },
        { revision: 0 },
      ]) {
        yield* Effect.flip(exportForkAdoption({ ...input, ...invalid }));
        assert.isFalse(yield* fs.exists(input.output));
      }
      const journal = input.database + "-wal";
      yield* fs.writeFileString(journal, "pending");
      const offline = yield* Effect.flip(exportForkAdoption(input));
      assert.equal(offline._tag === "ForkExportError" && offline.reason, "not-offline");
      assert.equal(yield* fs.readFileString(journal), "pending");
      yield* fs.remove(journal);
      for (const [reason, corrupt, restore] of [
        [
          "unsupported-fork",
          "UPDATE effect_sql_migrations SET name='ShellStopRequestIndex' WHERE migration_id=68",
          "UPDATE effect_sql_migrations SET name='ProjectKnowledge' WHERE migration_id=68",
        ],
        [
          "unsupported-fork",
          "CREATE TABLE federation_sql_migrations (migration_id INTEGER)",
          "DROP TABLE federation_sql_migrations",
        ],
        [
          "unsupported-fork",
          "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (777, 'Unknown')",
          "DELETE FROM effect_sql_migrations WHERE migration_id=777",
        ],
        [
          "reference-mismatch",
          "UPDATE project_knowledge_views SET fact_id='foreign'",
          "UPDATE project_knowledge_views SET fact_id='fact'",
        ],
        [
          "reference-mismatch",
          "UPDATE orchestration_v2_projection_threads SET project_id='other'",
          "UPDATE orchestration_v2_projection_threads SET project_id='project'",
        ],
        [
          "invalid-record",
          `UPDATE project_knowledge_facts SET origin_json='{"kind":"user","kind":"curator"}' WHERE id='fact'`,
          `UPDATE project_knowledge_facts SET origin_json='{"kind":"user"}' WHERE id='fact'`,
        ],
        [
          "forgotten-content",
          "UPDATE project_knowledge_fact_history SET reason='Private' WHERE fact_id='gone'",
          "UPDATE project_knowledge_fact_history SET reason=NULL",
        ],
        [
          "forgotten-content",
          `UPDATE project_knowledge_fact_history SET reason='Private', reviewed_fact_ids_json='["gone"]' WHERE fact_id='fact'`,
          "UPDATE project_knowledge_fact_history SET reason=NULL, reviewed_fact_ids_json='[]'",
        ],
        [
          "incomplete-history",
          "UPDATE project_knowledge_facts SET revision=4 WHERE id='fact'",
          "UPDATE project_knowledge_facts SET revision=3 WHERE id='fact'",
        ],
        [
          "oversized",
          "UPDATE project_knowledge_fact_history SET reason=replace(hex(zeroblob(50000)), '0', '🧪') WHERE fact_id='fact'",
          "UPDATE project_knowledge_fact_history SET reason=NULL",
        ],
        ["unsupported-fork", "DELETE FROM effect_sql_migrations WHERE migration_id=42", ""],
      ] as const) {
        yield* change(corrupt);
        const before = yield* fs.readFile(input.database);
        const failure = yield* Effect.flip(exportForkAdoption(input));
        assert.equal(failure._tag === "ForkExportError" && failure.reason, reason, corrupt);
        assert.isFalse(yield* fs.exists(input.output));
        assert.deepEqual(yield* fs.readFile(input.database), before);
        if (restore) yield* change(restore);
      }
    }).pipe(Effect.provide(services)),
);

it.effect("keeps references to a deleted thread after the fork purges its content", () =>
  Effect.gen(function* () {
    const { input, fs, layer } = yield* fixture();
    const change = (statement: string) =>
      SqlClient.SqlClient.use((sql) => sql.unsafe(statement)).pipe(Effect.provide(layer));
    const refuse = Effect.fnUntraced(function* () {
      const failure = yield* Effect.flip(exportForkAdoption(input));
      assert.equal(failure._tag === "ForkExportError" && failure.reason, "reference-mismatch");
      assert.isFalse(yield* fs.exists(input.output));
    });
    const threads = "UPDATE orchestration_v2_projection_threads SET";
    const messages = "UPDATE orchestration_v2_projection_messages SET";

    yield* change(`${threads} deleted_at='now'`);
    const deleted = yield* exportForkAdoption({ ...input, output: input.output + ".deleted.json" });
    assert.equal(deleted.sha256, reviewedCaptureSha256);

    // Content that is still stored has to match, even in a deleted thread.
    yield* change(`${messages} payload_json=json_set(payload_json, '$.threadId', 'elsewhere')`);
    yield* refuse();
    yield* change(`${messages} thread_id='elsewhere'`);
    yield* refuse();

    yield* change("DELETE FROM orchestration_v2_projection_messages");
    const purged = yield* exportForkAdoption({ ...input, output: input.output + ".purged.json" });
    assert.equal(purged.sha256, reviewedCaptureSha256);
    yield* change(`${threads} project_id='other'`);
    yield* refuse();
    yield* change(`${threads} project_id='project', deleted_at=NULL`);
    yield* refuse();

    // Leave the summary's purged tool item as the only missing evidence.
    yield* change(`${threads} deleted_at='now'`);
    const tool = JSON.stringify({
      kind: "turn_item",
      threadId: "thread",
      itemId: "tool",
      digest: message.digest,
    });
    yield* change(`UPDATE conversation_summaries
      SET payload_json=json_insert(payload_json, '$.sources[#]', json('${tool}'))`);
    yield* change(`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('tool', 'elsewhere', 0, 'command_execution', 'completed', 'now', '{}')`);
    yield* refuse();
    yield* change("DELETE FROM orchestration_v2_projection_turn_items");
    yield* exportForkAdoption(input);
    assert.include(yield* fs.readFileString(input.output), '\\"itemId\\":\\"tool\\"');
  }).pipe(Effect.provide(services)),
);

it.effect("requires the final curator review for a retirement without a reciprocal link", () =>
  Effect.gen(function* () {
    const { input, fs, layer } = yield* fixture();
    const change = (statement: string) =>
      SqlClient.SqlClient.use((sql) => sql.unsafe(statement)).pipe(Effect.provide(layer));
    const refuse = Effect.fnUntraced(function* () {
      const error = yield* Effect.flip(exportForkAdoption(input));
      assert.equal(error._tag === "ForkExportError" && error.reason, "reference-mismatch");
      assert.isFalse(yield* fs.exists(input.output));
    });
    yield* change(
      "UPDATE project_knowledge_facts SET superseded_by_id='fact', revision=3 WHERE id='gone'",
    );
    yield* change(`INSERT INTO project_knowledge_fact_history
        (project_id, fact_id, revision, event, actor_json, content, sources_json, trust_after,
         created_at, related_fact_id, reviewed_fact_ids_json)
        VALUES ('project','gone',3,'curated','{"kind":"curator"}',NULL,'[]',0,'now','fact','["gone"]')`);
    yield* refuse();
    const update = "UPDATE project_knowledge_fact_history SET ";
    const where = " WHERE fact_id='gone' AND revision=3";
    yield* change(
      update + `reviewed_fact_ids_json='["gone","fact"]', actor_json='{"kind":"user"}'` + where,
    );
    yield* refuse();
    yield* change(update + `actor_json='{"kind":"curator"}', related_fact_id=NULL` + where);
    yield* refuse();
    yield* change(update + "related_fact_id='fact'" + where);
    const receipt = yield* exportForkAdoption(input);
    assert.equal(receipt.counts.history, 3);
    const snapshot = JSON.parse(yield* fs.readFileString(input.output));
    assert.equal(snapshot.facts[0].supersedes_id, null);
    assert.equal(snapshot.facts[1].superseded_by_id, "fact");
    assert.equal(snapshot.facts[1].content, null);
  }).pipe(Effect.provide(services)),
);
