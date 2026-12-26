import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { FeatureProjectCollectionImplementation } from "@t3tools/plugin-api/feature-project-storage";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainStore from "./DomainStore.ts";
import * as ProjectStorage from "./FeatureProjectStorageStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Dispatches from "../textGeneration/FeatureProviderDispatches.ts";
import { purgeDeletedProjects } from "./ProjectPluginData.ts";

const environmentId = EnvironmentId.make("environment:plugin-data");
const at = "2026-12-01T00:00:00.000Z";
const plugins = ["test/maps", "test/disabled"] as const;

const layerFor = (filename?: string) => {
  const database =
    filename === undefined
      ? SqlitePersistence.layerMemory
      : SqlitePersistence.layerFromPath(filename).pipe(Layer.provide(NodeServices.layer));
  const stores = Layer.mergeAll(
    EventStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ).pipe(Layer.provideMerge(database));
  return Layer.mergeAll(
    EventSink.layer.pipe(Layer.provideMerge(DomainStore.layer)),
    EffectOutbox.layer,
    ProjectionMaintenance.layer,
    ProjectStorage.layer,
  ).pipe(Layer.provideMerge(stores), Layer.provide(NodeCrypto.layerSecureRandom));
};

/** Every table that names a plugin, with how one row for a project's thread is written. */
const ownedRows = (projectId: ProjectId, threadId: ThreadId, pluginId: string) => {
  const id = `${pluginId}:${threadId}`;
  const scope = JSON.stringify({ scope: { environmentId, projectId, threadId } });
  const task = JSON.stringify({ type: "plugin.task", pluginId, task: { payload: { text: id } } });
  return {
    plugin_project_collections: [pluginId, "map", projectId, 1, 1, 1, "[]"],
    plugin_project_records: [pluginId, "map", projectId, "home", 1, `{"text":"${id}"}`],
    plugin_project_commits: [pluginId, "map", projectId, "owner", null, "m", "c", "hash", 1],
    plugin_context_deliveries: [
      id,
      id,
      environmentId,
      projectId,
      threadId,
      "{}",
      "[]",
      "digest",
      "accepted",
      at,
      at,
      id,
      0,
    ],
    plugin_context_history: [
      null,
      environmentId,
      projectId,
      threadId,
      pluginId,
      "contributor",
      id,
      id,
      0,
      "{}",
    ],
    plugin_context_sources: [id, pluginId, "contributor", "local", "source", "1", 0],
    plugin_context_native_sessions: [
      id,
      environmentId,
      projectId,
      threadId,
      id,
      0,
      null,
      null,
      "idle",
      0,
    ],
    plugin_context_source_tombstones: [environmentId, projectId, threadId, pluginId, "source"],
    plugin_domain_aggregates: [pluginId, "domain", threadId, 1, 1, scope, null],
    plugin_domain_events: [null, pluginId, "domain", threadId, id, scope],
    plugin_domain_relations: [pluginId, "domain", threadId, "local", "elsewhere", "active"],
    plugin_domain_migrations: [pluginId, "domain", threadId, "m", "sum", 1, 2, 1, 2],
    plugin_domain_commands: [pluginId, "domain", id, scope],
    plugin_finalization_receipts: [pluginId, "final", 1, threadId, "run", "terminal", id, "{}"],
    plugin_thread_policy_observations: [
      id,
      threadId,
      1,
      id,
      1,
      "run-terminal",
      id,
      1,
      id,
      "{}",
      "processed",
      1,
      at,
      null,
      null,
      null,
      null,
      null,
      null,
      at,
      at,
      at,
    ],
    plugin_thread_policy_work_keys: [threadId, "task", pluginId, "domain", "k", "1", 1, id, id, id],
    plugin_thread_policy_approvals: [
      id,
      environmentId,
      projectId,
      threadId,
      id,
      "digest",
      "{}",
      "approved",
      at,
      at,
      at,
      1,
    ],
    plugin_thread_policy_approval_receipts: [id, threadId, "{}", "user", "{}"],
    t3_feature_provider_dispatches: [
      id,
      id,
      id,
      1,
      pluginId,
      "domain",
      environmentId,
      projectId,
      threadId,
      "codex",
      "model",
      "1",
      "1969-12-01T00:00:00.000Z",
      at,
      "returned",
      null,
    ],
    orchestration_command_receipts: [
      id,
      "thread",
      threadId,
      at,
      1,
      "accepted",
      null,
      "thread.policy.rebind",
    ],
    orchestration_v2_thread_policy_commands: [id, threadId, `{"config":"${id}"}`, "{}"],
    orchestration_v2_effect_outbox: [task],
  };
};
// The host's command receipt only makes room for the policy command above; it outlives the thread.
const hostTables = ["orchestration_command_receipts"];

/** Shared by the whole installation, or a host fence that carries no plugin content. */
const keptTables = [
  "plugin_context_erased_threads",
  "plugin_context_history_epoch",
  "plugin_context_native_boundaries",
  "plugin_domain_core_revisions",
  "plugin_domain_namespaces",
  "plugin_domain_task_definitions",
  "plugin_feature_state",
  "plugin_feature_state_adoptions",
  "plugin_feature_state_migrations",
  "plugin_finalization_definitions",
  "plugin_thread_policy_continuation_definitions",
  "plugin_thread_policy_stop_exceptions",
  "plugin_thread_policy_stop_fences",
];

const createProject = Effect.fn("ProjectPluginDataTest.createProject")(function* (
  name: string,
  workspaceRoot: string,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const projectId = ProjectId.make(`project:${name}`);
  const threadId = ThreadId.make(`thread:${name}`);
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make(`created:${name}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: name,
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  yield* sink.write({
    events: [
      threadCreatedEvent(
        `thread-created:${name}`,
        makeThread(threadId, DateTime.makeUnsafe(at), { projectId }),
      ),
    ],
  });
  return { projectId, threadId };
});
type Project = Effect.Success<ReturnType<typeof createProject>>;

/** Deletes the project's live threads first, as the project service does. */
const deleteProject = Effect.fn("ProjectPluginDataTest.deleteProject")(function* ({
  projectId,
}: Project) {
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* sql<{ thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE project_id = ${projectId} AND deleted_at IS NULL`;
  const deletedAt = DateTime.makeUnsafe(at);
  yield* sink.write({
    events: threads.map(({ thread_id }) => {
      const threadId = ThreadId.make(thread_id);
      return {
        id: EventId.make(`deleted:${threadId}`),
        type: "thread.deleted" as const,
        threadId,
        occurredAt: deletedAt,
        payload: makeThread(threadId, deletedAt, { projectId, deletedAt }),
      };
    }),
  });
  const commandId = CommandId.make(`delete:${projectId}`);
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.delete",
    acceptedAt: deletedAt,
    event: {
      eventId: EventId.make(`deleted:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.deleted",
      payload: { projectId, deletedAt: at },
    },
  });
});
/** As an older version left it: deleted, with nothing queued to remove the data. */
const markDeleted = Effect.fn("ProjectPluginDataTest.markDeleted")(function* (project: Project) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE projection_projects SET deleted_at = ${at} WHERE project_id = ${project.projectId}`;
  yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${at}
    WHERE thread_id = ${project.threadId}`;
});

const installPlugins = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const pluginId of plugins) {
    yield* sql`INSERT INTO plugin_domain_namespaces VALUES (${pluginId}, 'domain')`;
    yield* sql`INSERT INTO plugin_finalization_definitions VALUES (${pluginId}, 'final', 1, 'r', '{}', 0)`;
    yield* sql`INSERT INTO plugin_feature_state VALUES (${`state:${pluginId}`}, ${pluginId}, 1, 1, '{"all":1}')`;
  }
});

const writeRows = Effect.fn("ProjectPluginDataTest.writeRows")(function* ({
  projectId,
  threadId,
}: Project) {
  const sql = yield* SqlClient.SqlClient;
  for (const pluginId of plugins) {
    const { orchestration_v2_effect_outbox: tasks, ...rows } = ownedRows(
      projectId,
      threadId,
      pluginId,
    );
    for (const [table, values] of Object.entries(rows)) {
      yield* sql`INSERT INTO ${sql(table)} VALUES (${sql.csv(values.map((value) => sql`${value}`))})`;
    }
    for (const payload of tasks) {
      for (const status of ["succeeded", "failed"]) {
        const id = `task:${pluginId}:${threadId}:${status}`;
        yield* sql`INSERT INTO orchestration_v2_effect_outbox
          (effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
            available_at, created_at, updated_at, last_error)
          VALUES (${id}, ${id}, ${threadId}, 'plugin.task', ${payload}, ${status}, 1, ${at}, ${at},
            ${at}, ${status === "failed" ? `could not save ${id}` : null})`;
      }
    }
  }
});

const readTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const owned = Object.keys(ownedRows(ProjectId.make("p"), ThreadId.make("t"), "x"));
  const tables = [...owned, ...keptTables].filter((table) => !hostTables.includes(table));
  const contents: Record<string, ReadonlyArray<string>> = {};
  for (const table of tables) {
    const rows = yield* sql`SELECT * FROM ${sql(table)}`;
    contents[table] = rows.map((row) => JSON.stringify(row));
  }
  return contents;
});
/** The stored rows that mention a project or its thread. */
const rowsOf = (
  contents: Record<string, ReadonlyArray<string>>,
  { projectId, threadId }: Project,
) =>
  Object.fromEntries(
    Object.entries(contents)
      .map(
        ([table, rows]) =>
          [
            table,
            rows.filter((row) => row.includes(projectId) || row.includes(threadId)).length,
          ] as const,
      )
      .filter(([, count]) => count > 0),
  );

it.effect("decides for every plugin table whether a deleted project's rows go", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Includes any table with a plugin column, whatever its name.
    const tables = yield* sql<{ name: string }>`
      SELECT name FROM sqlite_schema WHERE type = 'table'
        AND (name LIKE 'plugin\\_%' ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM pragma_table_info(sqlite_schema.name) WHERE name = 'plugin_id'))
      ORDER BY name`;
    const known = new Set<string>([
      ...Object.keys(ownedRows(ProjectId.make("p"), ThreadId.make("t"), "x")),
      ...keptTables,
    ]);
    assert.deepEqual(
      tables.map(({ name }) => name).filter((name) => !known.has(name)),
      [],
    );
  }).pipe(Effect.provide(layerFor())),
);

it.effect("removes only the deleted project's data, for every plugin", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    yield* installPlugins;
    // The surviving project sits inside the deleted one's folder and extends its id.
    const gone = yield* createProject("shared", "/work/shared");
    const nested = yield* createProject("shared-nested", "/work/shared/packages/app");
    yield* writeRows(nested);
    const before = yield* readTables;
    yield* writeRows(gone);
    const populated = yield* readTables;
    for (const table of Object.keys(ownedRows(gone.projectId, gone.threadId, "x"))) {
      if (hostTables.includes(table)) continue;
      assert.isAbove(populated[table]!.length, before[table]!.length, table);
    }

    // Asking for a project that still exists removes nothing.
    assert.equal(yield* maintenance.purgeProjectPluginData(gone.projectId), 0);
    assert.deepEqual(yield* readTables, populated);

    yield* deleteProject(gone);
    assert.isAbove(yield* maintenance.purgeProjectPluginData(gone.projectId), 0);
    const { orchestration_v2_effect_outbox: outbox, ...after } = yield* readTables;
    const { orchestration_v2_effect_outbox: outboxBefore, ...expected } = before;
    // Deleting the thread moves the host's own revision counter on.
    const { plugin_domain_core_revisions: counters, ...kept } = after;
    const { plugin_domain_core_revisions: countersBefore, ...expectedKept } = expected;
    assert.lengthOf(counters!, countersBefore!.length);
    assert.deepEqual(kept, expectedKept);
    for (const row of outboxBefore!) assert.include(outbox!, row);
    // A failed effect holds back worktree cleanup, so its row stays without the plugin's text.
    const failed = yield* sql<{ status: string; payload: string; last_error: string | null }>`
      SELECT status, json_extract(payload_json, '$.task.payload') AS payload, last_error
      FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${gone.threadId} AND effect_type = 'plugin.task'`;
    assert.deepEqual(
      failed,
      plugins.map(() => ({ status: "failed", payload: null, last_error: null })) as never,
    );
    assert.equal(yield* maintenance.purgeProjectPluginData(gone.projectId), 0);
  }).pipe(Effect.provide(layerFor())),
);

it.effect.each([false, true])(
  "the maintenance pass removes data of projects deleted earlier (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* installPlugins;
      const gone = yield* createProject("earlier", "/work/earlier");
      const kept = yield* createProject("kept", "/work/kept");
      yield* writeRows(gone);
      yield* writeRows(kept);
      yield* markDeleted(gone);
      const keptRows = rowsOf(yield* readTables, kept);

      yield* maintenance.pruneEventStore(Effect.void, { offline });
      const contents = yield* readTables;
      // The failed tasks' emptied rows, and the host's revision counter for the thread.
      assert.deepEqual(rowsOf(contents, gone), {
        orchestration_v2_effect_outbox: 2,
        plugin_domain_core_revisions: 1,
      });
      assert.deepEqual(rowsOf(contents, kept), keptRows);
    }).pipe(Effect.provide(layerFor())),
);

/** As promoting a scratch project does: the thread moves, its stored rows keep the old project. */
const moveThread = ({ threadId }: Project, to: Project) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`UPDATE orchestration_v2_projection_threads SET project_id = ${to.projectId}
      WHERE thread_id = ${threadId}`,
  );
/** Counts the rows of a thread, leaving out what a project keeps for itself. */
const threadRows = ({ threadId }: Project) =>
  Effect.map(readTables, (contents) =>
    Object.fromEntries(
      Object.entries(contents)
        .filter(([table]) => !table.startsWith("plugin_project_"))
        .map(([table, rows]) => [table, rows.filter((row) => row.includes(threadId)).length])
        .filter(([, count]) => count !== 0),
    ),
  );

it.effect("a moved thread's data follows the project it is in now", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    yield* installPlugins;
    const scratch = yield* createProject("scratch", "/work/scratch");
    const promoted = yield* createProject("promoted", "/work/promoted");
    yield* writeRows(scratch);
    yield* moveThread(scratch, promoted);
    const before = yield* threadRows(scratch);

    yield* deleteProject(scratch);
    yield* maintenance.purgeProjectPluginData(scratch.projectId);
    yield* maintenance.pruneEventStore(Effect.void);
    assert.deepEqual(yield* threadRows(scratch), before);
    assert.lengthOf((yield* readTables).plugin_project_records!, 0);

    yield* deleteProject(promoted);
    yield* maintenance.purgeProjectPluginData(promoted.projectId);
    assert.deepEqual(yield* threadRows(scratch), {
      orchestration_v2_effect_outbox: 2,
      plugin_domain_core_revisions: 1,
    });
  }).pipe(Effect.provide(layerFor())),
);

it.effect("a live thread keeps its data even when its project is deleted", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    yield* installPlugins;
    const stranded = yield* createProject("stranded", "/work/stranded");
    yield* writeRows(stranded);
    const before = yield* threadRows(stranded);
    yield* sql`UPDATE projection_projects SET deleted_at = ${at}
      WHERE project_id = ${stranded.projectId}`;

    yield* maintenance.pruneEventStore(Effect.void);
    assert.deepEqual(yield* threadRows(stranded), before);
    assert.lengthOf((yield* readTables).plugin_project_records!, 0);
  }).pipe(Effect.provide(layerFor())),
);

it.effect("deleting a project gives a plugin none of its daily calls back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const ledger = yield* Dispatches.make;
    yield* installPlugins;
    const gone = yield* createProject("limited", "/work/limited");
    const live = yield* createProject("other", "/work/other");
    yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00.000Z"));
    const started = "2026-12-02T11:00:00.000Z";
    // Sent and answered, still running, refused before it was sent, and sent the day before.
    for (const [id, outcome, finished, at] of [
      ["sent", "returned", started, started],
      ["running", "unknown", null, started],
      ["refused", "unknown", started, started],
      ["yesterday", "returned", started, "2026-11-30T11:00:00.000Z"],
    ] as const)
      yield* sql`INSERT INTO t3_feature_provider_dispatches VALUES (${id}, ${`task:${id}`}, 'command',
        1, ${plugins[0]}, 'domain', ${environmentId}, ${gone.projectId}, ${gone.threadId}, 'codex',
        'model', '1', ${at}, ${finished}, ${outcome}, '{"inputTokens":7}')`;
    const calls = Effect.map(Dispatches.usageToday(sql), ({ plugins }) => plugins[0]?.calls);
    assert.equal(yield* calls, 2);

    yield* deleteProject(gone);
    yield* maintenance.purgeProjectPluginData(gone.projectId);
    yield* maintenance.pruneEventStore(Effect.void);
    assert.equal(yield* calls, 2);
    const kept = yield* sql<
      Record<string, unknown>
    >`SELECT * FROM t3_feature_provider_dispatches ORDER BY outcome`;
    // What the limit reads stays as it was, and nothing else does.
    assert.deepEqual(
      kept.map(({ dispatch_id: _id, ...row }) =>
        Object.fromEntries(
          Object.entries(row).filter(([, value]) => value !== "" && value !== null && value !== 0),
        ),
      ),
      [
        { plugin_id: plugins[0], started_at: started, finished_at: started, outcome: "returned" },
        { plugin_id: plugins[0], started_at: started, outcome: "unknown" },
      ],
    );
    for (const { dispatch_id } of kept) assert.match(String(dispatch_id), /^deleted-project:/);

    // Three a day: one is left.
    const call = (commandId: string) =>
      ledger.run(
        {
          taskId: "task",
          commandId,
          attempt: 1,
          pluginId: plugins[0],
          domainId: "domain",
          scope: { environmentId, ...live },
        },
        { instanceId: "codex", model: "model", revision: "1" },
        Effect.void,
        () => Effect.succeed("reply"),
      );
    yield* call("last");
    assert.equal((yield* Effect.flip(call("one-too-many"))).code, "daily-limit");

    yield* TestClock.setTime(Date.parse("2026-12-04T12:00:00.000Z"));
    yield* maintenance.pruneEventStore(Effect.void);
    assert.deepEqual(yield* sql`SELECT command_id FROM t3_feature_provider_dispatches`, [
      { command_id: "last" },
    ]);
  }).pipe(
    Effect.provide(
      Layer.merge(
        layerFor(),
        ServerSettings.ServerSettingsService.layerTest({
          pluginGeneration: { [plugins[0]]: { enabled: true, dailyCallLimit: 3 } },
        }),
      ),
    ),
  ),
);

it.effect("queues the removal of uploads that only a purged approval still names", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    yield* installPlugins;
    const gone = yield* createProject("uploads", "/work/uploads");
    const kept = yield* createProject("uploads-kept", "/work/uploads-kept");
    for (const project of [gone, kept]) {
      yield* writeRows(project);
      const record = JSON.stringify({
        payload: {
          command: {
            type: "message.dispatch",
            attachments: [{ id: `upload:${project.projectId}` }],
          },
        },
      });
      yield* sql`UPDATE plugin_thread_policy_approvals SET record_json = ${record}
        WHERE thread_id = ${project.threadId}`;
    }
    yield* sql`UPDATE plugin_thread_policy_approvals SET record_json = '{broken'
      WHERE proposal_id = ${`${plugins[1]}:${gone.threadId}`}`;
    yield* markDeleted(gone);

    yield* maintenance.pruneEventStore(Effect.void);
    assert.deepEqual(yield* sql`SELECT DISTINCT thread_id FROM plugin_thread_policy_approvals`, [
      { thread_id: kept.threadId },
    ]);
    const cleanup = yield* outbox
      .claimNext({ workerId: "worker", lane: "housekeeping" })
      .pipe(Effect.map(Option.getOrThrow));
    assert.equal(cleanup.threadId, gone.threadId);
    assert.deepEqual(cleanup.request, {
      type: "attachment.cleanup",
      attachmentIds: [`upload:${gone.projectId}`],
    });
    assert.isTrue(
      Option.isNone(yield* outbox.claimNext({ workerId: "worker", lane: "housekeeping" })),
    );
  }).pipe(Effect.provide(layerFor())),
);

it.effect("an unreadable row does not stop the purge", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    yield* installPlugins;
    const gone = yield* createProject("readable", "/work/readable");
    const kept = yield* createProject("unreadable", "/work/unreadable");
    yield* writeRows(gone);
    yield* writeRows(kept);
    yield* deleteProject(gone);
    yield* sql`UPDATE plugin_domain_commands SET receipt_json = '{broken'
      WHERE command_id LIKE ${`%${kept.threadId}`}`;
    yield* sql`UPDATE orchestration_v2_effect_outbox SET payload_json = '{broken'
      WHERE thread_id = ${gone.threadId} AND status = 'failed'`;
    const keptRows = rowsOf(yield* readTables, kept);

    const logged: Array<unknown> = [];
    yield* maintenance
      .pruneEventStore(Effect.void)
      .pipe(
        Effect.provide(Logger.layer([Logger.make(({ message }) => void logged.push(message))])),
      );
    const contents = yield* readTables;
    assert.deepEqual(rowsOf(contents, kept), keptRows);
    assert.deepEqual(yield* threadRows(gone), {
      orchestration_v2_effect_outbox: 2,
      plugin_domain_core_revisions: 1,
    });
    assert.notInclude(contents.orchestration_v2_effect_outbox!.join(), "{broken");
    assert.include(
      JSON.stringify(logged),
      JSON.stringify({ table: "plugin_domain_commands", rows: plugins.length }),
    );
  }).pipe(Effect.provide(layerFor())),
);

it.effect("keeps another project's row that takes over a purged row's place", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const gone = yield* createProject("reused", "/work/reused");
    const live = yield* createProject("reusing", "/work/reusing");
    for (const { projectId } of [gone, live]) {
      yield* sql`INSERT INTO plugin_project_collections
        VALUES ('test/maps', 'map', ${projectId}, 1, 1, 1, '[]')`;
    }
    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120)
      INSERT INTO plugin_project_records
      SELECT 'test/maps', 'map', ${gone.projectId}, 'key-' || i, 1, '{}' FROM n`;
    yield* deleteProject(gone);

    // Between two batches, the last row goes and a live project's row is stored in its place.
    const reuse = Effect.gen(function* () {
      const [last] = yield* sql<{ id: number }>`
        DELETE FROM plugin_project_records
        WHERE project_id = ${gone.projectId}
          AND rowid = (SELECT MAX(rowid) FROM plugin_project_records)
        RETURNING rowid AS id`;
      if (last === undefined) return;
      yield* sql`INSERT INTO plugin_project_records
        (rowid, plugin_id, collection_id, project_id, record_key, schema_version, value_json)
        VALUES (${last.id}, 'test/maps', 'map', ${live.projectId}, 'home', 1, '{}')`;
    }).pipe(Effect.orDie);
    yield* purgeDeletedProjects(gone.projectId, reuse);
    assert.deepEqual(yield* sql`SELECT project_id, record_key FROM plugin_project_records`, [
      { project_id: live.projectId, record_key: "home" },
    ]);
  }).pipe(Effect.provide(layerFor())),
);

it.effect("each delete looks its rows up instead of reading a whole table", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* installPlugins;
    const gone = yield* createProject("plan", "/work/plan");
    yield* writeRows(gone);
    yield* deleteProject(gone);
    const statements: Array<Statement.Statement<unknown>> = [];
    const recording = new Proxy(sql, {
      apply: (target, self, args) => {
        const statement = Reflect.apply(target, self, args);
        if (String(args[0]).startsWith("DELETE FROM")) statements.push(statement);
        return statement;
      },
    });
    yield* purgeDeletedProjects(gone.projectId).pipe(
      Effect.provideService(SqlClient.SqlClient, recording),
    );
    assert.isAbove(statements.length, 15);
    for (const statement of statements) {
      const [text, params] = statement.compile();
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params);
      assert.deepEqual(
        plan.filter(({ detail }) => detail.startsWith("SCAN")),
        [],
        text,
      );
    }
  }).pipe(Effect.provide(layerFor())),
);

it.live("finishes after the server stops halfway through", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-data-" });
    const filename = path.join(directory, "statev2.sqlite");
    const records = (projectId: ProjectId) =>
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM plugin_project_records WHERE project_id = ${projectId}`,
      ).pipe(Effect.map(([row]) => row!.count));
    const claim = Effect.flatMap(EffectOutbox.EffectOutboxV2, (outbox) =>
      outbox.claimNext({ workerId: "worker", lane: "housekeeping" }),
    ).pipe(Effect.map(Option.getOrThrow));

    const gone = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const project = yield* createProject("crash", "/work/crash");
      yield* sql`INSERT INTO plugin_project_collections
        VALUES ('test/maps', 'map', ${project.projectId}, 1, 1, 1, '[]')`;
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120)
        INSERT INTO plugin_project_records
        SELECT 'test/maps', 'map', ${project.projectId}, 'key-' || i, 1, '{}' FROM n`;
      yield* deleteProject(project);
      assert.equal((yield* claim).request.type, "plugin-data.purge");
      const stopped = yield* purgeDeletedProjects(project.projectId, Effect.interrupt).pipe(
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(stopped));
      const left = yield* records(project.projectId);
      assert.isTrue(left > 0 && left < 120, `${left} records left`);
      return project;
    }).pipe(Effect.provide(layerFor(filename)));

    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* outbox.reconcileAfterProcessLoss;
      const { request } = yield* claim;
      if (request.type !== "plugin-data.purge") return assert.fail(`Claimed ${request.type}`);
      assert.equal(request.projectId, gone.projectId);
      yield* maintenance.purgeProjectPluginData(request.projectId);
      assert.equal(yield* records(gone.projectId), 0);
    }).pipe(Effect.provide(layerFor(filename)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a plugin that keeps writing cannot bring a deleted project's data back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectStorage.FeatureProjectStorageStore;
    const sink = yield* EventSink.EventSinkV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    yield* installPlugins;
    const gone = yield* createProject("writer", "/work/writer");
    const collection: FeatureProjectCollectionImplementation = {
      declaration: { localId: "map", schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
      schema: Schema.Struct({ text: Schema.String }),
      migrations: [],
    };
    const binding = store.bind({
      pluginId: plugins[0],
      environmentId,
      collections: [collection],
      isCurrent: () => true,
    });
    // The plugin has not noticed the deletion: its own checks keep passing.
    const write = (mutationId: string, expectedRevision: number) =>
      binding.writer
        .commit("map", {
          mutationId,
          expectedRevision,
          changes: [{ type: "put", key: "home", value: { text: mutationId } }],
        })
        .pipe(
          Effect.provideService(ProjectStorage.ProjectStorageTask, {
            taskId: "task",
            commandId: "command",
            projectId: gone.projectId,
            isCurrent: Effect.succeed(true),
            claimCommit: () => () => {},
          }),
          Effect.provideService(FeatureServiceInvocation, {
            scope: { type: "project", environmentId, projectId: gone.projectId },
            principal: { taskId: "task", commandId: "command" },
            pluginId: plugins[0],
            consumerPluginId: plugins[0],
          }),
        );
    const save = (commandId: string, expectedRevision: number) =>
      sink.commitFeatureCommand({
        events: [],
        effects: [],
        isCurrent: () => true,
        write: {
          pluginId: plugins[0],
          domainId: "domain",
          scope: { environmentId, ...gone },
          commandId,
          commandName: "save",
          commandVersion: "1",
          fingerprint: "{}",
          stateVersion: 1,
          expectedRevision,
          coreRevisions: [],
          logicalTime: at,
          eventIds: [],
          plan: { state: {}, events: [], intents: [], jobs: [], result: null },
        },
      });
    const stored = sql`SELECT record_key FROM plugin_project_records
      UNION ALL SELECT collection_id FROM plugin_project_collections
      UNION ALL SELECT mutation_id FROM plugin_project_commits
      UNION ALL SELECT thread_id FROM plugin_domain_aggregates
      UNION ALL SELECT command_id FROM plugin_domain_commands`;
    assert.deepEqual(yield* write("first", 0), { revision: 1, replayed: false });
    yield* save("save-first", 0);
    assert.lengthOf(yield* stored, 5);

    yield* deleteProject(gone);
    assert.equal((yield* Effect.flip(write("before-purge", 1))).reason, "unavailable");
    assert.equal((yield* Effect.flip(save("save-before-purge", 1))).reason, "invalid-scope");
    yield* maintenance.purgeProjectPluginData(gone.projectId);
    assert.equal((yield* Effect.flip(write("after-purge", 0))).reason, "unavailable");
    assert.equal((yield* Effect.flip(save("save-after-purge", 0))).reason, "invalid-scope");
    assert.lengthOf(yield* stored, 0);
  }).pipe(Effect.provide(layerFor())),
);

it.effect.each(["history", "deliveries", "history and deliveries"] as const)(
  "a repair without the context %s still purges, and keeps sources it cannot place",
  (tables) =>
    Effect.gen(function* () {
      const missing = tables.split(" and ").map((table) => `plugin_context_${table}`);
      const sql = yield* SqlClient.SqlClient;
      yield* installPlugins;
      const gone = yield* createProject("partial", "/work/partial");
      yield* writeRows(gone);
      yield* markDeleted(gone);
      yield* sql`PRAGMA foreign_keys = OFF`;
      for (const table of missing) yield* sql`DROP TABLE ${sql(table)}`;
      yield* purgeDeletedProjects(gone.projectId);
      const sources = yield* sql`SELECT 1 FROM plugin_context_sources`;
      assert.lengthOf(sources, missing.length === 2 ? plugins.length : 0);
      assert.lengthOf(
        yield* sql`SELECT 1 FROM plugin_project_records WHERE project_id = ${gone.projectId}`,
        0,
      );
    }).pipe(Effect.provide(layerFor())),
);
