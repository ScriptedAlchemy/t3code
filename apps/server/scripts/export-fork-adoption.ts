#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as NodeSqlite from "node:sqlite";

import {
  ConversationSummary,
  conversationSummarySourceKey,
  KnowledgeMessageRef,
} from "./storedConversationSummary.ts";

const fork = "9f2b4fa64bfb7222973145fb1f636056766c34d0";
const rehearsal = "f43faaadad01125a4b1466add2f7025c2d688ef9";
const nightly407 = "831d177bb14e742d355c10727a2d9efe43c54286";
const nightly431 = "3f551820a0e6bf1a2b34ab8f96241fccff5fa32b";
const nightly441 = "54831c7a768c46c92e1764487b6fb6be0c63f62f";
const nightly457 = "218dd4e7601df09ce3a5373b0ea5a4f182aab2ef";
const agentRequests = "c21c66557f50829c4da1bfc79f03c32a365c880f";
const mainDec23 = "f5756dadd589deab5ee6422b9b7ecea91de496c6";

const federated = {
  ledger: "f86ccd092169c799add23125a900232b8375de890e54d0824f788397768960ae",
  federation: "4982bd017157b3965df52932ae887694ac173c1a0c37d59e7b6825eda9c271cf",
  // Migration 130 used a different slash-command index before the JSON validity check.
  schemas: [
    "a22a205bdbb02298a42eeface7ea5a318ef5003946634591be31661b88f60040",
    "f646aed0ef8d70ed53f803afeb080b0c519d604b642b6be49696a77652488673",
  ],
};
// Federation migration 158 adds the thread policy stop exceptions table.
const stopExceptions = {
  ledger: federated.ledger,
  federation: "ed73fd4c50e9a67d69939a735b4109752a930d80467f10d446d9fdfd8b46532b",
  schemas: [
    "3531788d5bfb29738a6dc24f86556f3a0a2ae9e8fd839e56485ab4c889162334",
    "f9bdfd9928eda45cf3b5b404be91eeaf2eeae3ba4984a381f77aca507d6e3585",
  ],
};
// The .457 server creates mcp_agent_requests outside the migration ledger.
const policySummaries = {
  ledger: federated.ledger,
  federation: "ead5776dacedc6faefdf512140c86c86659bc7d6f3cc7e26ca682fff00909e2e",
  schemas: [
    "1500ae1883215613f6dd0a0f4412d48246f2a8e906a0849dfbed4d14961c2168",
    "310741cc5f435eb40e4c7647324f6507ee989e9b8a75299732ba377b8ed6fe9d",
  ],
};
const forks = {
  [nightly457]: policySummaries,
  [nightly441]: stopExceptions,
  [nightly431]: federated,
  [nightly407]: federated,
  [mainDec23]: federated,
  [agentRequests]: federated,
  [fork]: {
    ledger: "1cdad6f2e04c4d3459b0a3c83a0f0f0ecfd44f7c0c422404224207d92e330475",
    schemas: ["de55e1ef13f074cc58dd7c9109d148c4f2fa44bfb0ce557657b4014cdf196a12"],
  },
  [rehearsal]: {
    ledger: "70075872bd7d5f2c14663d1a74945ce8214b26c95405275dd9e2d3591a1614eb",
    schemas: ["c5f3d6b6b0424b1618127e0107316378a070eee7188bca6d345b5ef059a7a84f"],
  },
};
const id = Schema.String.check(Schema.isPattern(/^[^\s\p{Cc}]{1,256}$/u));
const inputSchema = Schema.Struct({
  database: Schema.NonEmptyString,
  output: Schema.String.check(Schema.isEndingWith(".json")),
  sourceCommit: Schema.Literals([
    fork,
    rehearsal,
    nightly407,
    nightly431,
    nightly441,
    nightly457,
    mainDec23,
    agentRequests,
  ]),
  project: id,
  sourceEnvironment: id,
  targetEnvironment: id,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
}).check(Schema.makeFilter((input) => input.sourceEnvironment !== input.targetEnvironment));
const maxRowBytes = 262_144;
const maxBytes = 64 * 1024 * 1024;

class ForkExportError extends Schema.TaggedError<ForkExportError>()("ForkExportError", {
  reason: Schema.Literals([
    "invalid-input",
    "not-offline",
    "unsupported-fork",
    "invalid-record",
    "reference-mismatch",
    "forgotten-content",
    "incomplete-history",
    "oversized",
  ]),
}) {
  override get message() {
    return `Fork export refused: ${this.reason}`;
  }
}

function check(condition: unknown, reason: ForkExportError["reason"]): asserts condition {
  if (!condition) throw new ForkExportError({ reason });
}

const exact = { onExcessProperty: "error" } as const;
const factSource = Schema.Union([
  KnowledgeMessageRef,
  Schema.Struct({ kind: Schema.Literal("user") }),
]);
const sources = Schema.Array(factSource);
const summary = Schema.Struct({
  ...ConversationSummary.fields,
  _revision: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/))),
});
const items = Schema.Array(
  Schema.Struct({
    contextId: TrimmedNonEmptyString,
    label: Schema.String,
    context: Schema.Struct({
      environmentId: EnvironmentId,
      projectId: ProjectId,
      selections: Schema.Array(
        Schema.Union([
          KnowledgeMessageRef,
          Schema.Struct({
            kind: Schema.Literal("fact"),
            factId: TrimmedNonEmptyString,
            revision: PositiveInt,
          }),
        ]),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
      includeArchived: Schema.optionalKey(Schema.Boolean),
      maxBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 48_000 })),
    }),
    text: Schema.String,
    contentRemoved: Schema.optionalKey(Schema.Boolean),
  }),
);
const reviewed = Schema.Array(id);
const origin = Schema.Struct({ kind: id, threadId: Schema.optionalKey(id) });
const search = Schema.Struct({
  rootRequestId: id,
  ranking: Schema.NullOr(
    Schema.Struct({ matches: Schema.Array(Schema.Struct({ factId: id, revision: Schema.Int })) }),
  ),
});

type Row = Record<string, NodeSqlite.SQLOutputValue>;

function readSnapshot(db: NodeSqlite.DatabaseSync, input: typeof inputSchema.Type) {
  const projectId = input.project;
  const environmentId = input.sourceEnvironment;
  check(
    db
      .prepare("SELECT 1 FROM projection_projects WHERE project_id = ? AND deleted_at IS NULL")
      .get(projectId),
    "reference-mismatch",
  );
  const thread = db.prepare(`SELECT deleted_at FROM orchestration_v2_projection_threads
    WHERE project_id = ? AND thread_id = ?
      AND json_extract(payload_json, '$.id') = thread_id AND json_extract(payload_json, '$.projectId') = project_id`);
  const message = db.prepare(`SELECT run_id FROM orchestration_v2_projection_messages
    WHERE thread_id = ? AND message_id = ? AND json_extract(payload_json, '$.id') = message_id
      AND json_extract(payload_json, '$.threadId') = thread_id AND json_extract(payload_json, '$.runId') IS run_id`);
  const tool = db.prepare(`SELECT 1 FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ? AND turn_item_id = ? AND json_extract(payload_json, '$.id') = turn_item_id
      AND json_extract(payload_json, '$.threadId') = thread_id`);
  const storedMessage = db.prepare(
    "SELECT 1 FROM orchestration_v2_projection_messages WHERE message_id = ?",
  );
  const storedTool = db.prepare(
    "SELECT 1 FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ?",
  );
  const duplicateKey = db.prepare(
    "SELECT 1 FROM json_tree(?) GROUP BY parent, key HAVING count(*) > 1 LIMIT 1",
  );
  function parse<Shape extends Schema.Decoder<unknown>>(
    shape: Shape,
    value: unknown,
    strict = true,
  ) {
    check(typeof value === "string" && !duplicateKey.get(value), "invalid-record");
    return Schema.decodeSync(Schema.fromJsonString(shape), strict ? exact : {})(value);
  }
  function checkThread(threadId: unknown): asserts threadId is string {
    check(typeof threadId === "string" && thread.get(projectId, threadId), "reference-mismatch");
  }
  // The fork keeps a deleted thread's row and purges its messages and tool items. An item that
  // is still stored must match its reference.
  function checkPurged(threadId: string, stored: unknown) {
    check(!stored && thread.get(projectId, threadId)?.deleted_at != null, "reference-mismatch");
  }
  function checkMessage(ref: { threadId: string; messageId: string; runId?: string | undefined }) {
    checkThread(ref.threadId);
    const row = message.get(ref.threadId, ref.messageId);
    if (!row) return checkPurged(ref.threadId, storedMessage.get(ref.messageId));
    check(ref.runId === undefined || ref.runId === row.run_id, "reference-mismatch");
  }

  let bytes = 0;
  function rows(table: string, order: string, redact?: (row: Row) => void) {
    const result: Row[] = [];
    for (const row of db
      .prepare(`SELECT * FROM ${table} WHERE project_id = ? ORDER BY ${order}`)
      .iterate(projectId)) {
      check(
        Object.values(row).every(
          (value) =>
            value === null ||
            typeof value === "string" ||
            (typeof value === "number" && Number.isFinite(value)),
        ),
        "invalid-record",
      );
      redact?.(row);
      const size = Buffer.byteLength(JSON.stringify(row));
      check(size <= maxRowBytes, "oversized");
      bytes += size;
      check(bytes <= maxBytes, "oversized");
      result.push(row);
    }
    return result;
  }

  const facts = rows("project_knowledge_facts", "id");
  const byId = new Map(facts.map((row) => [row.id, row]));
  function factFor(key: unknown) {
    const fact = typeof key === "string" && byId.get(key);
    check(
      fact && typeof fact.id === "string" && typeof fact.revision === "number",
      "reference-mismatch",
    );
    return {
      id: fact.id,
      revision: fact.revision,
      status: fact.status,
      supersedes: fact.supersedes_id,
      supersededBy: fact.superseded_by_id,
    };
  }
  const history = rows("project_knowledge_fact_history", "sequence");
  const revisions = new Map<string, number>();
  const curated = new Set<string>();
  for (const row of [...facts, ...history]) {
    const fact = factFor(row.fact_id ?? row.id);
    const actor = parse(origin, row.actor_json ?? row.origin_json, false);
    if (actor.threadId) checkThread(actor.threadId);
    const references = parse(sources, row.sources_json);
    for (const ref of references) if (ref.kind === "message") checkMessage(ref);
    if (fact.status === "forgotten") {
      check(
        row.content === null &&
          !references.length &&
          row.reason == null &&
          (row.sequence !== undefined ||
            (row.entities_json === "[]" && row.tags_json === "[]" && row.forgotten_at)),
        "forgotten-content",
      );
    }
    if (row.supersedes_id != null)
      check(factFor(row.supersedes_id).supersededBy === fact.id, "reference-mismatch");
    if (row.related_fact_id != null) factFor(row.related_fact_id);
    if (row.sequence === undefined) continue;
    const previous = revisions.get(fact.id);
    check(
      typeof row.revision === "number" &&
        (previous === undefined
          ? row.event === "baseline" ||
            row.event === "forgotten" ||
            (row.event === "created" && row.revision === 1)
          : row.event !== "baseline" &&
            row.event !== "created" &&
            row.revision >= previous &&
            row.revision <= previous + 1),
      "incomplete-history",
    );
    if (row.event === "forgotten")
      check(fact.status === "forgotten" && row.revision === fact.revision, "forgotten-content");
    revisions.set(fact.id, row.revision);
    const reviewedIds = parse(reviewed, row.reviewed_fact_ids_json);
    if (row.event === "curated" && fact.status === "forgotten" && row.revision === fact.revision) {
      check(
        actor.kind === "curator" &&
          row.related_fact_id === fact.supersededBy &&
          reviewedIds.includes(fact.id) &&
          (row.related_fact_id === null ||
            (row.related_fact_id !== fact.id &&
              reviewedIds.includes(factFor(row.related_fact_id).id))),
        "reference-mismatch",
      );
      curated.add(fact.id);
    } else {
      curated.delete(fact.id);
    }
    for (const key of reviewedIds) {
      check(factFor(key).status !== "forgotten" || row.reason === null, "forgotten-content");
    }
  }
  for (const fact of facts) {
    check(
      typeof fact.id === "string" && revisions.get(fact.id) === fact.revision,
      "incomplete-history",
    );

    // Curation can retire multiple facts in favor of one existing fact. Only a
    // matching final curator event can stand in for a reciprocal replacement.
    if (fact.superseded_by_id != null) {
      const replacement = factFor(fact.superseded_by_id);
      check(replacement.supersedes === fact.id || curated.has(fact.id), "reference-mismatch");
    }
  }

  const commands = rows("project_knowledge_commands", "command_id");
  const commandIds = new Set(commands.map((row) => row.command_id));
  for (const row of commands) {
    if (row.search_json === null) factFor(row.fact_id);
    else {
      const receipt = parse(search, row.search_json, false);
      check(row.fact_id === null && commandIds.has(receipt.rootRequestId), "reference-mismatch");
      for (const match of receipt.ranking?.matches ?? []) {
        check(match.revision <= factFor(match.factId).revision, "reference-mismatch");
      }
    }
  }
  const deliveries = rows("project_knowledge_deliveries", "attempt_id, message_id", (row) => {
    checkThread(row.thread_id);
    check(typeof row.message_id === "string", "reference-mismatch");
    checkMessage({ threadId: row.thread_id, messageId: row.message_id });
    row.items_json = JSON.stringify(
      parse(items, row.items_json).map(({ text, ...item }) => {
        const { context } = item;
        check(
          context.projectId === projectId && context.environmentId === environmentId,
          "reference-mismatch",
        );
        for (const selection of context.selections) {
          if (selection.kind === "message") checkMessage(selection);
          else {
            const fact = factFor(selection.factId);
            check(selection.revision <= fact.revision, "reference-mismatch");
            check(
              fact.status !== "forgotten" || (item.contentRemoved && text === ""),
              "forgotten-content",
            );
          }
        }
        return item;
      }),
    );
  });
  const views = rows("project_knowledge_views", "thread_id, fact_id");
  for (const view of views) {
    checkThread(view.thread_id);
    factFor(view.fact_id);
  }
  const child = db.prepare(
    "SELECT 1 FROM conversation_summaries WHERE project_id = ? AND thread_id = ? AND summary_id = ?",
  );
  const summaries = rows("conversation_summaries", "summary_id", (row) => {
    checkThread(row.thread_id);
    const payload = parse(summary, row.payload_json);
    check(
      payload.id === row.summary_id &&
        payload.projectId === projectId &&
        payload.threadId === row.thread_id &&
        payload.createdAt === row.created_at,
      "reference-mismatch",
    );
    for (const ref of payload.sources) {
      check(ref.threadId === payload.threadId, "reference-mismatch");
      if (ref.kind === "message") checkMessage(ref);
      else if (ref.kind === "turn_item") {
        if (!tool.get(ref.threadId, ref.itemId))
          checkPurged(ref.threadId, storedTool.get(ref.itemId));
      } else check(child.get(projectId, ref.threadId, ref.summaryId), "reference-mismatch");
    }
    const keys = new Set(payload.sources.map(conversationSummarySourceKey));
    const statements = payload.statements.map(({ citations }) => {
      check(
        citations.every((key) => keys.has(key)),
        "reference-mismatch",
      );
      return { citations };
    });
    row.payload_json = JSON.stringify({ ...payload, statements });
  });

  const tables = { facts, history, commands, deliveries, views, summaries };
  const json = JSON.stringify({
    format: "t3-project-adoption-v1",
    environmentId,
    projectId,
    ...tables,
  });
  check(Buffer.byteLength(json) <= maxBytes, "oversized");
  return {
    json,
    receipt: {
      source: { environmentId, projectId },
      target: { environmentId: input.targetEnvironment, projectId },
      revision: input.revision,
      counts: Object.fromEntries(
        Object.entries(tables).map(([name, entries]) => [name, entries.length]),
      ),
    },
  };
}

const isExportError = Schema.is(ForkExportError);
const isInput = Schema.is(inputSchema);
const readFork = <Value>(read: () => Value) =>
  Effect.try({
    try: read,
    catch: (error) =>
      isExportError(error) ? error : new ForkExportError({ reason: "invalid-record" }),
  });

export const exportForkAdoption = Effect.fn("exportForkAdoption")(function* (input: unknown) {
  if (!isInput(input)) return yield* new ForkExportError({ reason: "invalid-input" });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha256 = (text: string) => digest.digestHex(Digest.sha256, new TextEncoder().encode(text));
  const database = yield* fs.realPath(input.database);
  const url = yield* path.toFileUrl(database);
  url.searchParams.set("immutable", "1");
  const offline = Effect.gen(function* () {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      if (yield* fs.exists(database + suffix))
        return yield* new ForkExportError({ reason: "not-offline" });
    }
    return yield* fs.stat(database);
  });
  const before = yield* offline;
  const db = yield* Effect.acquireRelease(
    readFork(() => new NodeSqlite.DatabaseSync(url.href, { readOnly: true })),
    (connection) => Effect.sync(() => connection.close()),
  );
  const expected = forks[input.sourceCommit];
  yield* readFork(() => db.exec("PRAGMA query_only = ON; BEGIN"));
  const fingerprint = (query: string) =>
    readFork(() => JSON.stringify(db.prepare(query).all())).pipe(Effect.flatMap(sha256));
  const schema = yield* fingerprint(
    "SELECT type, name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name",
  );
  if (!expected.schemas.includes(schema))
    return yield* new ForkExportError({ reason: "unsupported-fork" });
  const ledger = yield* fingerprint(
    "SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id",
  );
  if (ledger !== expected.ledger) return yield* new ForkExportError({ reason: "unsupported-fork" });
  if ("federation" in expected) {
    const federation = yield* fingerprint(
      "SELECT migration_id, name FROM federation_sql_migrations ORDER BY migration_id",
    );
    if (federation !== expected.federation)
      return yield* new ForkExportError({ reason: "unsupported-fork" });
  }
  const { json, receipt } = yield* readFork(() => readSnapshot(db, input));
  const hash = yield* sha256(json);
  const after = yield* offline;
  if (
    before.size !== after.size ||
    !Equal.equals(before.mtime, after.mtime) ||
    !Equal.equals(before.ino, after.ino)
  ) {
    return yield* new ForkExportError({ reason: "not-offline" });
  }
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(input.output),
    prefix: ".fork-adoption-",
  });
  const staging = path.join(directory, "snapshot.json");
  yield* fs.writeFileString(staging, json, { flag: "wx", mode: 0o600 });
  yield* fs.link(staging, input.output);
  return { ...receipt, sha256: hash };
}, Effect.scoped);

if (import.meta.main) {
  const command = Command.make(
    "export-fork-adoption",
    {
      database: Flag.String("database"),
      sourceCommit: Flag.String("source-commit"),
      sourceEnvironment: Flag.String("source-environment"),
      targetEnvironment: Flag.String("target-environment"),
      project: Flag.String("project"),
      revision: Flag.Int("revision"),
      output: Flag.String("output"),
    },
    (options) =>
      exportForkAdoption(options).pipe(
        Effect.flatMap((receipt) => Console.log(JSON.stringify(receipt))),
      ),
  ).pipe(
    Command.withDescription(
      "Export one project from a closed fork snapshot to a new file. Keep the JSON receipt on stdout separately to verify the archive.",
    ),
  );
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, Digest.layerWebCrypto)),
    NodeRuntime.runMain,
  );
}
