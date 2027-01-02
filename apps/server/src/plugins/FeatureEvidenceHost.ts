// oxlint-disable-next-line effecttsgo/node-builtin-import -- The checkout digest must match the isolated worker's SHA-256 of the native realpath.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Use native realpath and bigint directory identities for Git checkout evidence.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "@effect/platform-node/NodePath";
import { EnvironmentId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts/orchestrationV2";
import { PluginOperationScope } from "@t3tools/contracts/plugins";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  FEATURE_EVIDENCE_RECORDS_MAX_CHARACTERS,
  FeatureCheckoutIdentity,
  FeatureCheckpointFileVersionQuery,
  type FeatureCheckpointFileVersion,
  FeatureEvidence,
  FeatureEvidenceChanges,
  FeatureEvidenceChangesQuery,
  FeatureEvidenceError,
  type FeatureEvidenceKind,
  FeatureEvidencePage,
  FeatureEvidenceQuery,
  FeatureEvidenceRecord,
  FeatureEvidenceRecordQuery,
  FeatureEvidenceRecords,
  FeatureEvidenceRecordsQuery,
  FeatureEvidenceWorkspace,
  FeatureLatestCompactionQuery,
  FeatureLinkedPullRequest,
  FeatureLinkedPullRequestQuery,
  FeatureProjectEvidence,
  FeatureProjectEvidenceChanges,
  FeatureProjectEvidenceChangesQuery,
} from "@t3tools/plugin-api/feature-evidence";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { WorkspaceAccess } from "./FeatureProjectRepositories.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProgressBuffer from "../orchestration-v2/ProgressBuffer.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { recordSources, savesStepsFirst } from "../orchestration-v2/stepEvidence.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  legacyThreadPullRequestKey,
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import { checkpointCheckoutFingerprint } from "../vcs/CheckpointCheckout.ts";
import { CHECKPOINT_REFS_PREFIX } from "../vcs/VcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

type EvidenceSelection = Pick<
  FeatureEvidenceQuery,
  "kind" | "runId" | "activeOnly" | "turnItemFilter" | "limit"
> & {
  readonly threadId: ThreadId;
  readonly afterId?: string;
};

const evidenceTable = (kind: FeatureEvidenceKind) => {
  switch (kind) {
    case "thread":
      return { table: "orchestration_v2_projection_threads", id: "thread_id", run: false };
    case "message":
      return { table: "orchestration_v2_projection_messages", id: "message_id", run: true };
    case "run":
      return { table: "orchestration_v2_projection_runs", id: "run_id", run: true };
    case "turn-item":
      return { table: "orchestration_v2_projection_turn_items", id: "turn_item_id", run: true };
    case "node":
      return { table: "orchestration_v2_projection_nodes", id: "node_id", run: true };
    case "subagent":
      return { table: "orchestration_v2_projection_subagents", id: "subagent_id", run: true };
    case "runtime-request":
      return {
        table: "orchestration_v2_projection_runtime_requests",
        id: "runtime_request_id",
        run: false,
      };
    case "provider-thread":
      return {
        table: "orchestration_v2_projection_provider_threads",
        id: "provider_thread_id",
        run: false,
      };
  }
};

function freezeDecodedInput<Input>(input: Input): Input {
  if (
    Array.isArray(input) ||
    (input !== null &&
      typeof input === "object" &&
      Object.getPrototypeOf(input) === Object.prototype)
  ) {
    for (const value of Object.values(input)) freezeDecodedInput(value);
    Object.freeze(input);
  }
  return input;
}

const Cursor = Schema.fromJsonString(
  Schema.Struct({
    scope: PluginOperationScope,
    revision: FeatureEvidencePage.fields.revision,
    prunedThrough: Schema.optionalKey(FeatureEvidenceChangesQuery.fields.afterSequence),
    coveredAfter: Schema.optionalKey(FeatureEvidenceChangesQuery.fields.afterSequence),
    kind: FeatureEvidenceQuery.fields.kind,
    runId: Schema.NullOr(RunId),
    activeOnly: FeatureEvidenceQuery.fields.activeOnly,
    turnItemFilter: FeatureEvidenceQuery.fields.turnItemFilter,
    messageMetadata: FeatureEvidenceQuery.fields.messageMetadata,
    afterId: FeatureEvidenceRecordQuery.fields.id,
  }),
);
const decodeCursor = Schema.decodeUnknownEffect(Cursor);
const encodeCursor = Schema.encodeEffect(Cursor);
const decodeQuery = Schema.decodeUnknownEffect(FeatureEvidenceQuery);
const decodeRecordQuery = Schema.decodeUnknownEffect(FeatureEvidenceRecordQuery);
const decodeRecordsQuery = Schema.decodeUnknownEffect(FeatureEvidenceRecordsQuery);
const encodeRecordIds = Schema.encodeEffect(
  Schema.fromJsonString(FeatureEvidenceRecordsQuery.fields.ids),
);
const decodeChangesQuery = Schema.decodeUnknownEffect(FeatureEvidenceChangesQuery);
const decodeScope = Schema.decodeUnknownEffect(PluginOperationScope);
const decodeWorkspace = Schema.decodeEffect(FeatureEvidenceWorkspace);
const checkoutDirectory = Schema.Struct({ path: Schema.String, identity: Schema.String });
const encodeCheckoutBinding = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Tuple([checkoutDirectory, checkoutDirectory, checkoutDirectory, checkoutDirectory]),
  ),
);
const decodeCheckoutIdentity = Schema.decodeEffect(FeatureCheckoutIdentity);
const decodeRevision = Schema.decodeUnknownEffect(FeatureEvidencePage.fields.revision);
const decodePage = Schema.decodeEffect(FeatureEvidencePage);
const decodeMessageItems = Schema.decodeUnknownEffect(
  Schema.Array(FeatureEvidencePage.fields.items.value),
);
const decodeMessageTimestamp = Schema.decodeUnknownOption(
  OrchestrationV2ConversationMessageJson.fields.createdAt,
);
const decodeCheckpointFileVersionQuery = Schema.decodeUnknownEffect(
  FeatureCheckpointFileVersionQuery,
  { onExcessProperty: "error" },
);
const checkpointFileVersionLimit = 64;
const decodeLatestCompactionQuery = Schema.decodeUnknownEffect(FeatureLatestCompactionQuery);
const isTurnItemStatus = Schema.is(OrchestrationV2TurnItemStatus);
const decodeRecord = Schema.decodeEffect(FeatureEvidenceRecord);
const decodeRecords = Schema.decodeEffect(FeatureEvidenceRecords);
const decodeChanges = Schema.decodeEffect(FeatureEvidenceChanges);
const decodeLinkedPullRequestQuery = Schema.decodeUnknownEffect(FeatureLinkedPullRequestQuery);
const unknownRevision = { _tag: "unknown" } as const;
const isGitObjectId = (value: string | undefined): value is string =>
  value !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
/** A head the host named for this part; anything else stays unknown rather than inferred. */
const reportedRevision = (sha: string | undefined) =>
  isGitObjectId(sha) ? ({ _tag: "reported", sha } as const) : unknownRevision;
/** The provider's own read time when it reports one, else when this read returned. */
const observedAt = (epochMillis: number | undefined) =>
  epochMillis !== undefined && Number.isFinite(epochMillis)
    ? Effect.succeed(DateTime.formatIso(DateTime.makeUnsafe(epochMillis)))
    : Effect.map(DateTime.now, DateTime.formatIso);
const decodeLinkedPullRequest = Schema.decodeUnknownEffect(FeatureLinkedPullRequest);
const isEvidenceError = Schema.is(FeatureEvidenceError);
const mapEvidenceError = Effect.mapError((cause: unknown) =>
  isEvidenceError(cause) ? cause : new FeatureEvidenceError({ reason: "internal" }),
);
// Older project cursors may have acknowledged moves whose previous owners were pruned.
const PROJECT_CURSOR_METADATA_VERSION = `${OrchestrationEventStore.THREAD_METADATA_VERSION}:1`;
const ProjectCursor = Schema.fromJsonString(
  Schema.Struct({
    environmentId: EnvironmentId,
    projectId: ProjectId,
    workerId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2_048)),
    afterSequence: FeatureEvidenceChangesQuery.fields.afterSequence,
    throughSequence: Schema.NullOr(FeatureEvidenceChangesQuery.fields.afterSequence),
    evidenceVersion: Schema.optionalKey(Schema.Literal("2")),
    metadataVersion: Schema.optionalKey(Schema.String),
    coveredAfter: Schema.optionalKey(FeatureEvidenceChangesQuery.fields.afterSequence),
    prunedThrough: Schema.optionalKey(FeatureEvidenceChangesQuery.fields.afterSequence),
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

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const checkoutUnavailable = () => new FeatureEvidenceError({ reason: "unavailable" });
const realPath = (path: string) =>
  Effect.tryPromise({ try: () => NodeFSP.realpath(path), catch: checkoutUnavailable });
const directory = Effect.fn("FeatureEvidenceHost.checkoutDirectory")(function* (path: string) {
  const canonical = yield* realPath(path);
  const stat = yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(canonical, { bigint: true }),
    catch: checkoutUnavailable,
  });
  if (!stat.isDirectory()) return yield* checkoutUnavailable();
  return { path: canonical, identity: [stat.dev, stat.ino, stat.birthtimeNs].join(":") };
});
const asInvalidEvidence = (reason: "invalid-scope" | "invalid-input" | "internal") =>
  // oxlint-disable-next-line t3code/require-error-cause -- Parser failures can contain evidence queries or other private data.
  Effect.mapError(() => new FeatureEvidenceError({ reason }));

export const unavailableEvidence = (reason: "undeclared" | "unavailable") => {
  const fail = () => Effect.fail(new FeatureEvidenceError({ reason }));
  return FeatureEvidence.of({
    readWorkspace: Effect.suspend(fail),
    readCheckoutIdentity: fail,
    query: fail,
    readRecord: fail,
    readRecords: fail,
    readChanges: fail,
    readLinkedPullRequest: fail,
  });
};

export const unavailableProjectEvidence = (reason: "undeclared" | "unavailable") => {
  const fail = () => Effect.fail(new FeatureEvidenceError({ reason }));
  return FeatureProjectEvidence.of({ thread: fail, readChanges: fail, awaitChange: fail });
};

export interface LinkedPullRequestSource {
  readonly scope: PluginOperationScope;
  readonly linkKey: FeatureLinkedPullRequest["linkKey"];
  readonly revision: string;
  readonly binding: Pick<FeatureEvidenceWorkspace, "workspaceRoot" | "worktreePath" | "branch"> &
    Pick<ThreadPullRequestLink, "linkedAt" | "url" | "source">;
}
export class LinkedPullRequestObservation extends Context.Service<
  LinkedPullRequestObservation,
  { readonly record: (source: LinkedPullRequestSource) => void }
>()("t3/plugins/FeatureEvidenceHost/LinkedPullRequestObservation") {}

export interface EvidenceChangeSource {
  readonly scope: PluginOperationScope;
  readonly revision: string;
}
export class EvidenceChangeObservation extends Context.Service<
  EvidenceChangeObservation,
  { readonly record: (source: EvidenceChangeSource) => void }
>()("t3/plugins/FeatureEvidenceHost/EvidenceChangeObservation") {}

export class FeatureEvidenceHost extends Context.Service<
  FeatureEvidenceHost,
  {
    readonly bind: (input: {
      readonly scope: PluginOperationScope;
      readonly version?: "1" | "2" | "3";
      readonly latestCompaction?: boolean;
      readonly checkpointFileVersions?: boolean;
      readonly workspaceAccess?: WorkspaceAccess;
      readonly isCurrent: Effect.Effect<boolean, FeatureEvidenceError>;
    }) => FeatureEvidence["Service"];
    readonly bindProject: (input: {
      readonly projectId: ProjectId;
      readonly workerId: string;
      readonly version?: "1" | "2";
      readonly latestCompaction?: boolean;
      readonly workspaceAccess?: WorkspaceAccess;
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
  const paths = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const vcs = yield* Effect.serviceOption(VcsProcess.VcsProcess);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const git = Option.isSome(vcs)
    ? vcs.value
    : Option.isSome(spawner)
      ? yield* VcsProcess.make.pipe(
          Effect.provideService(
            ProcessRunner.ProcessRunner,
            yield* ProcessRunner.make().pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
            ),
          ),
        )
      : undefined;

  const resolveCheckout = Effect.fn("FeatureEvidenceHost.resolveCheckout")(function* (
    path: string,
  ) {
    if (!git || !paths.isAbsolute(path) || paths.resolve(path) !== path)
      return yield* checkoutUnavailable();
    const root = yield* directory(path);
    const result = yield* git
      .run({
        operation: "FeatureEvidenceHost.resolveCheckout",
        command: "git",
        cwd: root.path,
        spawnCwd: process.cwd(),
        args: [
          "--no-optional-locks",
          ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "-C",
          root.path,
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--git-common-dir",
          "--absolute-git-dir",
        ],
        env: {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
          GIT_NO_LAZY_FETCH: "1",
        },
        timeoutMs: 5_000,
        maxOutputBytes: 16_384,
        outputMode: "error",
      })
      .pipe(Effect.mapError(checkoutUnavailable));
    const [top, common, gitDirectory, ...rest] = result.stdout.replace(/\n$/, "").split("\n");
    if (
      !top ||
      !common ||
      !gitDirectory ||
      rest.length > 0 ||
      result.stdoutInvalidUtf8 ||
      !paths.isAbsolute(top) ||
      !paths.isAbsolute(common) ||
      !paths.isAbsolute(gitDirectory) ||
      (yield* realPath(top)) !== root.path
    )
      return yield* checkoutUnavailable();
    return { root, common: yield* directory(common), gitDirectory: yield* directory(gitDirectory) };
  });

  const evidenceActive = (kind: FeatureEvidenceKind) => {
    switch (kind) {
      case "run":
        return sql`status IN ('queued', 'preparing', 'starting', 'running', 'waiting')`;
      case "node":
      case "subagent":
        return sql`status IN ('pending', 'running', 'waiting')`;
      case "runtime-request":
        return sql`status = 'pending'`;
      case "provider-thread":
        return sql`(status = 'active' OR CASE WHEN json_valid(payload_json)
          THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0 ELSE 0 END)`;
      default:
        return sql`0`;
    }
  };
  const evidenceOwner = (kind: FeatureEvidenceKind, threadId: ThreadId) =>
    kind === "provider-thread"
      ? sql`evidence_owner_thread_id = ${threadId}`
      : sql`thread_id = ${threadId}`;

  // Activity moves only the column, so a thread's stored JSON can hold an older time.
  const evidencePayload = (kind: FeatureEvidenceKind) =>
    kind === "thread" ? sql`json_set(payload_json, '$.updatedAt', updated_at)` : sql`payload_json`;

  const rebuildsSteps = (kind: FeatureEvidenceKind) => recordSources(kind).includes("rebuilt");

  /** The rows of these ids, with the steps T3 rebuilds for its own readers in place of stored ones. */
  const evidenceSource = Effect.fnUntraced(function* (
    kind: FeatureEvidenceKind,
    threadId: ThreadId,
    ids: ReadonlyArray<string>,
  ) {
    const { table } = evidenceTable(kind);
    if (!rebuildsSteps(kind)) return sql`${sql(table)}`;
    const nodeIds = ids.map((id) => NodeId.make(id));
    const steps = yield* projections.stepNodeRows(threadId, { nodeIds }, true);
    return sql`(
      SELECT node_id, thread_id, payload_json FROM ${sql(table)}
      WHERE node_id IN (SELECT value FROM json_each(${yield* encodeRecordIds(ids)}))
      UNION ALL
      SELECT node_id, thread_id, payload_json
      FROM (${steps})
    )`;
  });

  const readNodePage = Effect.fn("FeatureEvidenceHost.readNodePage")(function* (
    input: EvidenceSelection,
  ) {
    const active = input.activeOnly === true;
    const after = input.afterId === undefined ? sql`` : sql`AND node_id > ${input.afterId}`;
    const steps = yield* projections.stepNodeRows(
      input.threadId,
      input.runId === undefined ? {} : { nodeRunId: input.runId },
      !active,
    );
    // Choose the page before rebuilding any step: that parses an item, which may be megabytes.
    const page = yield* sql<{ id: string; runId: RunId | null; characters: number | null }>`
      SELECT * FROM (
        SELECT * FROM (
          SELECT node_id AS id, run_id AS "runId", length(payload_json) AS characters
          FROM orchestration_v2_projection_nodes
            ${active ? sql`INDEXED BY orchestration_v2_projection_nodes_evidence_active_idx` : sql``}
          WHERE thread_id = ${input.threadId} ${active ? sql`AND ${evidenceActive("node")}` : sql``}
            ${input.runId === undefined ? sql`` : sql`AND run_id = ${input.runId}`} ${after}
          ORDER BY node_id LIMIT ${input.limit}
        )
        UNION ALL
        SELECT * FROM (
          SELECT node_id AS id, run_id AS "runId", NULL AS characters FROM (${steps})
          WHERE TRUE ${after} ORDER BY node_id LIMIT ${input.limit}
        )
      ) ORDER BY id LIMIT ${input.limit}
    `;
    const nodeIds = page.flatMap((row) => (row.characters === null ? [NodeId.make(row.id)] : []));
    const rebuilt =
      nodeIds.length === 0
        ? []
        : yield* sql<{ id: string; characters: number }>`
          SELECT node_id AS id, length(payload_json) AS characters
          FROM (${yield* projections.stepNodeRows(input.threadId, { nodeIds }, true)})
        `;
    const sizes = new Map(rebuilt.map((row) => [row.id, row.characters]));
    return page.map((row) => ({ ...row, characters: row.characters ?? sizes.get(row.id)! }));
  });

  const readEvidenceRecords = Effect.fn("FeatureEvidenceHost.readEvidenceRecords")(function* (
    input: EvidenceSelection,
  ) {
    if (rebuildsSteps(input.kind)) return yield* readNodePage(input);
    if (input.turnItemFilter === "messages") {
      // Plan the page from index columns before reading any bodies, even for a tool-heavy run.
      const index =
        input.runId === undefined
          ? sql`INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx`
          : sql`INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx`;
      return yield* sql<FeatureEvidencePage["items"][number]>`
        WITH page AS MATERIALIZED (
          SELECT rowid AS item FROM orchestration_v2_projection_turn_items ${index}
          WHERE thread_id = ${input.threadId} AND type IN ('user_message', 'assistant_message')
            ${input.runId === undefined ? sql`` : sql`AND run_id = ${input.runId} AND inline_work_output >= 0`}
            ${input.afterId === undefined ? sql`` : sql`AND turn_item_id > ${input.afterId}`}
          ORDER BY turn_item_id LIMIT ${input.limit}
        )
        SELECT turn_item_id AS id, run_id AS "runId", length(payload_json) AS characters,
          evidence_revision AS "recordRevision"
        FROM page CROSS JOIN orchestration_v2_projection_turn_items AS record ON record.rowid = page.item
        ORDER BY turn_item_id
      `;
    }
    const table = evidenceTable(input.kind);
    const index =
      input.activeOnly === true
        ? sql`INDEXED BY ${sql(`${table.table}_evidence_active_idx`)}`
        : input.turnItemFilter !== undefined
          ? sql`INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx`
          : sql``;
    const hasRecordRevision =
      input.turnItemFilter !== undefined && input.turnItemFilter !== "compactions";
    return yield* sql<FeatureEvidencePage["items"][number]>`
        SELECT ${sql(table.id)} AS id, ${table.run ? sql`run_id` : sql`NULL`} AS "runId", length(${evidencePayload(input.kind)}) AS characters
          ${hasRecordRevision ? sql`, evidence_revision AS "recordRevision"` : sql``}
          ${input.turnItemFilter === "compactions" ? sql`, status AS "turnItemStatus", updated_at AS "turnItemUpdatedAt"` : sql``}
        FROM ${sql(table.table)} ${index}
        WHERE ${evidenceOwner(input.kind, input.threadId)}
          ${input.activeOnly === true ? sql`AND ${evidenceActive(input.kind)}` : sql``}
          ${input.turnItemFilter === "file-changes" ? sql`AND type IN ('file_change', 'checkpoint')` : sql``}
          ${input.turnItemFilter === "compactions" ? sql`AND type = 'compaction'` : sql``}
          ${input.turnItemFilter === "active-tools" ? sql`AND type IN ('file_change', 'command_execution', 'file_search', 'web_search', 'dynamic_tool') AND status IN ('pending', 'running', 'waiting')` : sql``}
          ${input.turnItemFilter === "finished-tools" ? sql`AND type IN ('command_execution', 'file_search', 'web_search', 'dynamic_tool') AND status IN ('completed', 'failed', 'cancelled', 'interrupted')` : sql``}
          ${input.afterId === undefined ? sql`` : sql`AND ${sql(table.id)} > ${input.afterId}`}
          ${input.runId === undefined ? sql`` : sql`AND run_id = ${input.runId}`}
        ORDER BY ${sql(table.id)} ASC
        LIMIT ${input.limit}
      `;
  });

  const readEvidenceRecord = Effect.fn("FeatureEvidenceHost.readEvidenceRecord")(function* (
    input: FeatureEvidenceRecordQuery & {
      readonly threadId: ThreadId;
      readonly includeRecordRevision: boolean;
    },
  ) {
    const table = evidenceTable(input.kind);
    // Slice before transferring from SQLite: a historical tool result may be megabytes.
    const rows = yield* sql<
      Pick<FeatureEvidenceRecord, "json" | "characters" | "recordRevision"> & {
        readCharacters: number;
      }
    >`
        SELECT substr(${evidencePayload(input.kind)}, ${input.offset + 1}, ${input.limit}) AS json,
          length(${evidencePayload(input.kind)}) AS characters,
          length(substr(${evidencePayload(input.kind)}, ${input.offset + 1}, ${input.limit})) AS "readCharacters"
          ${input.includeRecordRevision ? sql`, evidence_revision AS "recordRevision"` : sql``}
        FROM ${yield* evidenceSource(input.kind, input.threadId, [input.id])}
        WHERE ${evidenceOwner(input.kind, input.threadId)} AND ${sql(table.id)} = ${input.id}
        LIMIT 1
      `;
    return rows[0] ?? null;
  });

  const readEvidenceRecordBatch = Effect.fn("FeatureEvidenceHost.readEvidenceRecordBatch")(
    function* (input: {
      readonly kind: FeatureEvidenceKind;
      readonly threadId: ThreadId;
      readonly ids: ReadonlyArray<string>;
      readonly includeRecordRevision: boolean;
    }) {
      const table = evidenceTable(input.kind);
      const maximum = FEATURE_EVIDENCE_RECORDS_MAX_CHARACTERS;
      const ids = yield* encodeRecordIds(input.ids);
      const source = yield* evidenceSource(input.kind, input.threadId, input.ids);
      // Choose what fits before transferring from SQLite: a historical tool result may be megabytes.
      return yield* sql<{
        id: string;
        characters: number;
        json: string | null;
        recordRevision?: string;
      }>`
        WITH requested AS MATERIALIZED (
          SELECT key AS position, value AS id FROM json_each(${ids})
        ), sized AS MATERIALIZED (
          SELECT requested.position, requested.id, length(${evidencePayload(input.kind)}) AS characters
          FROM requested CROSS JOIN ${source} AS record
            ON record.${sql(table.id)} = requested.id
          WHERE ${evidenceOwner(input.kind, input.threadId)}
        ), filled AS (
          SELECT position, id, characters,
            SUM(CASE WHEN characters <= ${maximum} THEN characters ELSE 0 END)
              OVER (ORDER BY position ROWS UNBOUNDED PRECEDING) AS total
          FROM sized
        )
        SELECT filled.id, filled.characters,
          CASE WHEN filled.characters <= ${maximum} AND filled.total <= ${maximum}
            THEN ${evidencePayload(input.kind)} END AS json
          ${input.includeRecordRevision ? sql`, record.evidence_revision AS "recordRevision"` : sql``}
        FROM filled CROSS JOIN ${source} AS record
          ON record.${sql(table.id)} = filled.id
        ORDER BY filled.position
      `;
    },
  );

  const readMessageMetadata = Effect.fn("FeatureEvidenceHost.readMessageMetadata")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runId?: RunId;
      readonly afterId?: string;
      readonly limit: number;
    }) {
      // Limit extracted provenance values to the evidence record identifier budget.
      const field = (path: string) => sql`CASE
        WHEN json_type(message.payload_json, ${path}) = 'text'
          AND length(json_extract(message.payload_json, ${path})) <= 2048
        THEN json_extract(message.payload_json, ${path}) END`;
      const rows = yield* sql<{
        id: string;
        runId: string | null;
        characters: number;
        threadId: string;
        role: string;
        createdAt: string;
        createdBy: string | null;
        creationSource: string | null;
        senderThreadId: string | null;
        hasSender: number;
        linkedEnvironmentId: string | null;
        linkedThreadId: string | null;
        hasLinkedSender: number;
        consistent: number | null;
      }>`
        WITH page AS MATERIALIZED (
          SELECT message_id
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${input.threadId}
            ${input.runId === undefined ? sql`` : sql`AND run_id = ${input.runId}`}
            ${input.afterId === undefined ? sql`` : sql`AND message_id > ${input.afterId}`}
          ORDER BY message_id
          LIMIT ${input.limit}
        )
        SELECT message.message_id AS id, message.run_id AS "runId",
          length(message.payload_json) AS characters, message.thread_id AS "threadId",
          message.role, message.created_at AS "createdAt",
          ${field("$.createdBy")} AS "createdBy",
          ${field("$.creationSource")} AS "creationSource",
          ${field("$.senderThreadId")} AS "senderThreadId",
          json_type(message.payload_json, '$.senderThreadId') IS NOT NULL AS "hasSender",
          ${field("$.linkedSender.environmentId")} AS "linkedEnvironmentId",
          ${field("$.linkedSender.threadId")} AS "linkedThreadId",
          json_type(message.payload_json, '$.linkedSender') IS NOT NULL AS "hasLinkedSender",
          (
            ${field("$.id")} IS message.message_id
            AND ${field("$.threadId")} IS message.thread_id
            AND ${field("$.role")} IS message.role
            AND ${field("$.createdAt")} IS message.created_at
            AND CASE WHEN message.run_id IS NULL
              THEN json_type(message.payload_json, '$.runId') = 'null'
              ELSE ${field("$.runId")} IS message.run_id END
          ) AS consistent
        FROM page JOIN orchestration_v2_projection_messages AS message USING (message_id)
        ORDER BY message.message_id
      `;
      if (
        rows.some(
          (row) => row.consistent !== 1 || Option.isNone(decodeMessageTimestamp(row.createdAt)),
        )
      )
        return yield* new FeatureEvidenceError({ reason: "internal" });
      return yield* decodeMessageItems(
        rows.map((row) => ({
          id: row.id,
          runId: row.runId,
          characters: row.characters,
          message: {
            threadId: row.threadId,
            role: row.role,
            createdAt: row.createdAt,
            createdBy: row.createdBy,
            creationSource: row.creationSource,
            ...(row.hasSender ? { senderThreadId: row.senderThreadId } : {}),
            ...(row.hasLinkedSender
              ? {
                  linkedSender: {
                    environmentId: row.linkedEnvironmentId,
                    threadId: row.linkedThreadId,
                  },
                }
              : {}),
          },
        })),
      );
    },
  );

  const bind: FeatureEvidenceHost["Service"]["bind"] = ({
    scope: inputScope,
    workspaceAccess,
    isCurrent,
    version = "1",
    latestCompaction = false,
    checkpointFileVersions = false,
  }) => {
    const scope = Object.freeze({ ...inputScope });
    const current = Effect.gen(function* () {
      if (!(yield* isCurrent)) return yield* new FeatureEvidenceError({ reason: "stale" });
    });
    const workspace = Effect.gen(function* () {
      yield* decodeScope(scope).pipe(asInvalidEvidence("invalid-scope"));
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
      const watermark = Math.max(pruned, yield* events.latestEvidenceSequence);
      const snapshot = {
        scope,
        prunedThrough: pruned,
        coveredAfter: version === "3" ? yield* events.executionEvidenceCoveredAfter : 0,
        revision: OrchestrationEventStore.evidenceRevision(
          sequence,
          version === "3" ? "execution" : "thread",
        ),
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
      };
      return snapshot satisfies FeatureEvidenceWorkspace;
    });
    type Snapshot = Effect.Success<typeof workspace>;
    const read = <A, E>(
      allowDeleted: boolean,
      callback: (snapshot: Snapshot) => Effect.Effect<A, E>,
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
          mapEvidenceError,
          Effect.map(freezeDecodedInput),
        );

    const saveSteps = (read: { readonly boundToSnapshot: boolean }) =>
      savesStepsFirst(read)
        ? ProgressBuffer.flushSteps(sql, scope.threadId).pipe(mapEvidenceError)
        : Effect.void;

    // The live thread payload also contains the branch and worktree path. Protect both its
    // chunks and their reported lengths, while leaving messages and tool history available.
    const readWorkspaceRecord = <A, E>(
      allowDeleted: boolean,
      callback: (snapshot: Snapshot) => Effect.Effect<A, E>,
    ) => {
      if (!workspaceAccess) return read(allowDeleted, callback);
      return Effect.gen(function* () {
        const snapshot = yield* read(false, Effect.succeed);
        const grant = yield* workspaceAccess(scope.projectId, snapshot.worktreePath).pipe(
          Effect.mapError(checkoutUnavailable),
        );
        yield* grant.verify.pipe(Effect.mapError(checkoutUnavailable));
        // Messages can advance the revision during verification. Read under the verified
        // checkout and let revision-bound requests check their cursor against that snapshot.
        return yield* read<A, E | FeatureEvidenceError>(false, (latest) =>
          latest.worktreePath === snapshot.worktreePath &&
          latest.workspaceRoot === snapshot.workspaceRoot
            ? callback(latest)
            : Effect.fail(checkoutUnavailable()),
        );
      });
    };
    const readEvidence = (kind: FeatureEvidenceKind) =>
      kind === "thread" ? readWorkspaceRecord : read;
    const readLatestCompaction = Effect.fn("FeatureEvidence.readLatestCompaction")(function* (
      input: FeatureLatestCompactionQuery,
    ) {
      const { revision } = yield* decodeLatestCompactionQuery(input).pipe(
        asInvalidEvidence("invalid-input"),
      );
      return yield* read(false, (snapshot) =>
        Effect.gen(function* () {
          if (revision !== snapshot.revision)
            return yield* new FeatureEvidenceError({ reason: "stale" });
          const [latest] = yield* sql<{
            readonly updatedAt: string;
            readonly status: string;
            readonly conflicting: number;
          }>`
            WITH latest AS (
              SELECT updated_at, status
              FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_compaction_idx
              WHERE thread_id = ${scope.threadId} AND type = 'compaction'
              ORDER BY updated_at DESC, status ASC
              LIMIT 1
            )
            SELECT latest.updated_at AS "updatedAt", latest.status,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items AS tied
                INDEXED BY orchestration_v2_projection_turn_items_compaction_idx
                WHERE tied.thread_id = ${scope.threadId} AND tied.type = 'compaction'
                  AND tied.updated_at = latest.updated_at AND tied.status > latest.status
              ) AS conflicting
            FROM latest
          `;
          if (latest === undefined) return { _tag: "absent" as const, revision };
          const { updatedAt, status, conflicting } = latest;
          const at = DateTime.make(updatedAt);
          if (Option.isNone(at) || DateTime.formatIso(at.value) !== updatedAt)
            return { _tag: "unavailable" as const, revision };
          if (conflicting) return { _tag: "ambiguous" as const, revision, updatedAt };
          if (!isTurnItemStatus(status)) return { _tag: "unavailable" as const, revision };
          // Run and provider-thread records can change across attempts. The item does
          // not independently persist the provider instance that emitted it.
          return {
            _tag: "observed" as const,
            revision,
            updatedAt,
            status,
            providerInstanceId: null,
          };
        }),
      );
    });
    const requireRecordKind = (kind: FeatureEvidenceKind) =>
      (kind === "thread" && version === "1") || (executionKinds.has(kind) && version !== "3")
        ? Effect.fail(new FeatureEvidenceError({ reason: "undeclared" }))
        : Effect.void;

    const checkoutAtRevision = Effect.fn("FeatureEvidence.checkoutAtRevision")(function* (
      input: string,
    ) {
      const revision = yield* decodeRevision(input).pipe(asInvalidEvidence("invalid-input"));
      const checkedWorkspace = read(false, (snapshot) => {
        if (snapshot.revision !== revision)
          return Effect.fail(new FeatureEvidenceError({ reason: "stale" }));
        if (snapshot.projectArchived || snapshot.threadArchived)
          return Effect.fail(new FeatureEvidenceError({ reason: "invalid-scope" }));
        return Effect.succeed(snapshot);
      });
      const before = yield* checkedWorkspace;
      const grant = yield* (
        workspaceAccess?.(scope.projectId, before.worktreePath).pipe(
          Effect.mapError(checkoutUnavailable),
        ) ?? Effect.undefined
      );
      const project = yield* resolveCheckout(before.workspaceRoot);
      const checkout =
        before.cwd === before.workspaceRoot ? project : yield* resolveCheckout(before.cwd);
      if (
        checkout.common.path !== project.common.path ||
        checkout.common.identity !== project.common.identity
      )
        return yield* checkoutUnavailable();

      const stillBound = Effect.fnUntraced(function* (path: string, expected: typeof project.root) {
        const observed = yield* directory(path).pipe(
          Effect.tapError((error) =>
            Effect.logDebug("Checkout identity changed", { reason: error.reason }),
          ),
          Effect.mapError(() => new FeatureEvidenceError({ reason: "stale" })),
        );
        if (observed.path !== expected.path || observed.identity !== expected.identity)
          return yield* new FeatureEvidenceError({ reason: "stale" });
      });
      yield* stillBound(before.workspaceRoot, project.root);
      if (before.cwd !== before.workspaceRoot) yield* stillBound(before.cwd, checkout.root);
      yield* stillBound(project.common.path, project.common);
      yield* stillBound(checkout.gitDirectory.path, checkout.gitDirectory);

      if (grant) yield* grant.verify.pipe(Effect.mapError(checkoutUnavailable));
      const after = yield* checkedWorkspace;
      if (before.cwd !== after.cwd || before.workspaceRoot !== after.workspaceRoot)
        return yield* new FeatureEvidenceError({ reason: "stale" });
      const binding = yield* encodeCheckoutBinding([
        project.root,
        checkout.root,
        project.common,
        checkout.gitDirectory,
      ]).pipe(asInvalidEvidence("internal"));
      const identity = yield* decodeCheckoutIdentity({
        digest: sha256(checkout.root.path),
        binding: sha256(binding),
      }).pipe(Effect.map(freezeDecodedInput), asInvalidEvidence("internal"));
      return { snapshot: after, checkout, identity };
    });
    const readCheckpointFileVersion = Effect.fn("FeatureEvidence.readCheckpointFileVersion")(
      function* (input: FeatureCheckpointFileVersionQuery) {
        const query = yield* decodeCheckpointFileVersionQuery(input).pipe(
          asInvalidEvidence("invalid-input"),
        );
        if (
          query.path.includes("\0") ||
          query.path.includes("\\") ||
          /^[a-z]:/i.test(query.path) ||
          query.path.split("/").some((part) => !part || part === "." || part === "..")
        ) {
          return yield* new FeatureEvidenceError({ reason: "invalid-input" });
        }
        if (!git) return { _tag: "unavailable" } as const;
        const vcsProcess = git;
        const before = yield* checkoutAtRevision(query.revision);
        if (before.identity.binding !== query.checkoutBinding) return { _tag: "stale" } as const;
        const fingerprint = yield* checkpointCheckoutFingerprint(before.checkout.root.path, paths);
        if (fingerprint === null) return { _tag: "unavailable" } as const;
        const candidates = yield* read(false, (snapshot) =>
          Effect.gen(function* () {
            if (snapshot.revision !== query.revision || snapshot.cwd !== before.snapshot.cwd)
              return yield* new FeatureEvidenceError({ reason: "stale" });
            const rows = yield* sql<{
              readonly id: string;
              readonly capturedAt: string;
              readonly ordinal: number;
              readonly scopeId: string;
              readonly status: string;
              readonly projectId: string | null;
              readonly ref: string | null;
              readonly cwd: string | null;
              readonly checkout: string | null;
              readonly commit: string | null;
            }>`
              WITH candidates AS MATERIALIZED (
                SELECT rowid AS position
                FROM orchestration_v2_projection_checkpoints
                INDEXED BY orchestration_v2_projection_checkpoints_thread_idx
                WHERE thread_id = ${scope.threadId}
                ORDER BY rowid DESC LIMIT ${checkpointFileVersionLimit + 1}
              )
              SELECT checkpoint_id AS id, captured_at AS "capturedAt", ordinal_within_scope AS ordinal,
                checkpoint.scope_id AS "scopeId", status, json_extract(checkpoint.payload_json, '$.ref') AS ref,
                json_extract(owner.payload_json, '$.cwd') AS cwd,
                json_extract(checkpoint.payload_json, '$.treeObservation.projectId') AS "projectId",
                json_extract(checkpoint.payload_json, '$.treeObservation.checkout') AS checkout,
                json_extract(checkpoint.payload_json, '$.treeObservation.commit') AS "commit"
              FROM candidates CROSS JOIN orchestration_v2_projection_checkpoints AS checkpoint
                ON checkpoint.rowid = candidates.position
              LEFT JOIN orchestration_v2_projection_checkpoint_scopes AS owner
                ON owner.scope_id = checkpoint.scope_id AND owner.thread_id = ${scope.threadId}
              ORDER BY checkpoint.captured_at DESC, candidates.position DESC
            `;
            return { rows, pruned: snapshot.prunedThrough !== 0 };
          }),
        );
        const gitRead = (args: ReadonlyArray<string>) =>
          vcsProcess
            .run({
              operation: "FeatureEvidenceHost.verifyCheckpointTree",
              command: "git",
              cwd: before.checkout.root.path,
              args: [
                "--no-optional-locks",
                "--no-replace-objects",
                "--literal-pathspecs",
                ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
                "--git-dir",
                before.checkout.gitDirectory.path,
                "--work-tree",
                before.checkout.root.path,
                ...args,
              ],
              env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NAMESPACE: undefined },
              timeoutMs: 2_000,
              maxOutputBytes: 32_768,
              outputMode: "error",
            })
            .pipe(Effect.option);
        const refMatches = (ref: string, commit: string) =>
          gitRead(["rev-parse", "--verify", "--end-of-options", ref]).pipe(
            Effect.map(
              (resolved) =>
                Option.isSome(resolved) &&
                !resolved.value.stdoutInvalidUtf8 &&
                resolved.value.stdout.trim() === commit,
            ),
          );
        const inspected = yield* Effect.forEach(
          candidates.rows.slice(0, checkpointFileVersionLimit),
          Effect.fnUntraced(function* (row) {
            // A reused ordinal can point at a different commit until its new record is projected.
            const scopeHash = NodeCrypto.createHash("sha256").update(row.scopeId).digest("hex");
            const scopeKey = Base64Url.encode(scopeHash.slice(0, 32));
            const ref = `${CHECKPOINT_REFS_PREFIX}/${scopeKey}/ordinal/${row.ordinal}`;
            if (row.projectId !== null && row.projectId !== scope.projectId) return "skip" as const;
            if (row.cwd === null) return "partial" as const;
            if (
              row.checkout === null &&
              row.cwd !== before.snapshot.cwd &&
              row.cwd !== before.checkout.root.path
            )
              return "skip" as const;
            if (row.checkout !== null && row.checkout !== fingerprint) return "skip" as const;
            if (
              row.status !== "ready" ||
              row.ref !== ref ||
              row.commit === null ||
              !isGitObjectId(row.commit) ||
              row.checkout === null ||
              row.projectId === null ||
              !Option.isSome(decodeMessageTimestamp(row.capturedAt))
            )
              return "partial" as const;
            if (!(yield* refMatches(ref, row.commit))) return "partial" as const;
            const tree = yield* gitRead([
              "ls-tree",
              "--full-tree",
              "-z",
              row.commit,
              "--",
              query.path,
            ]);
            if (Option.isNone(tree) || tree.value.stdoutInvalidUtf8) return "partial" as const;
            const entry = `blob ${query.blobOid}\t${query.path}\0`;
            return tree.value.stdout === `100644 ${entry}` ||
              tree.value.stdout === `100755 ${entry}`
              ? { ...row, ref, commit: row.commit }
              : ("skip" as const);
          }),
          { concurrency: 8 },
        ).pipe(Effect.timeoutOption(5_000));
        const found = Option.getOrUndefined(inspected)?.find((row) => typeof row !== "string");
        const blob =
          found === undefined ? Option.none() : yield* gitRead(["cat-file", "-t", query.blobOid]);
        const stillPresent =
          found === undefined ||
          (Option.isSome(blob) &&
            blob.value.stdout.trim() === "blob" &&
            (yield* refMatches(found.ref, found.commit)));
        const after = yield* checkoutAtRevision(query.revision).pipe(Effect.option);
        if (
          Option.isNone(after) ||
          after.value.identity.binding !== query.checkoutBinding ||
          fingerprint !== (yield* checkpointCheckoutFingerprint(before.checkout.root.path, paths))
        )
          return { _tag: "stale" } as const;
        if (found && stillPresent) {
          return {
            _tag: "match",
            observationId: sha256(
              [found.id, found.commit, found.capturedAt, fingerprint].join("\0"),
            ),
            capturedAt: found.capturedAt,
          } as const;
        }
        return {
          _tag:
            !stillPresent ||
            candidates.pruned ||
            candidates.rows.length > checkpointFileVersionLimit ||
            Option.isNone(inspected) ||
            inspected.value.includes("partial")
              ? "partial"
              : "no-match",
        } satisfies FeatureCheckpointFileVersion;
      },
      Effect.catchIf(
        (error) => error.reason !== "invalid-input" && error.reason !== "invalid-scope",
        (error) =>
          Effect.succeed({ _tag: error.reason === "stale" ? "stale" : "unavailable" } as const),
      ),
    );
    return FeatureEvidence.of({
      readWorkspace: saveSteps({ boundToSnapshot: false }).pipe(
        Effect.andThen(
          readWorkspaceRecord(true, (snapshot) =>
            Effect.gen(function* () {
              const {
                prunedThrough: _prunedThrough,
                coveredAfter: _coveredAfter,
                ...workspace
              } = snapshot;
              if (version === "1") return yield* decodeWorkspace(workspace);
              const linkedPullRequestRevision = OrchestrationEventStore.evidenceRevision(
                yield* events.linkedPullRequestRevision(scope),
                "linked-pr",
              );
              return yield* decodeWorkspace({ ...workspace, linkedPullRequestRevision });
            }),
          ),
        ),
      ),
      readCheckoutIdentity: Effect.fn("FeatureEvidence.readCheckoutIdentity")((revision) =>
        checkoutAtRevision(revision).pipe(Effect.map(({ identity }) => identity)),
      ),
      ...(checkpointFileVersions && version === "3" && { readCheckpointFileVersion }),
      readLinkedPullRequest: Effect.fn("FeatureEvidence.readLinkedPullRequest")(function* (input) {
        if (version === "1") return yield* new FeatureEvidenceError({ reason: "undeclared" });
        const query = yield* decodeLinkedPullRequestQuery(input).pipe(
          asInvalidEvidence("invalid-input"),
        );
        const source = yield* read(false, (snapshot) =>
          Effect.gen(function* () {
            if (snapshot.projectArchived || snapshot.threadArchived)
              return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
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
              revision: yield* events.linkedPullRequestRevision(scope),
            };
          }),
        );
        // A contributor can recover provider errors into context based on this local link.
        const observer = yield* Effect.serviceOption(LinkedPullRequestObservation);
        if (Option.isSome(observer)) {
          observer.value.record({
            scope,
            linkKey: source.linkKey,
            revision: OrchestrationEventStore.evidenceRevision(source.revision, "linked-pr"),
            binding: {
              workspaceRoot: source.snapshot.workspaceRoot,
              worktreePath: source.snapshot.worktreePath,
              branch: source.snapshot.branch,
              linkedAt: source.link.linkedAt,
              url: source.link.url,
              source: source.link.source,
            },
          });
        }
        if (Option.isNone(pullRequests))
          return yield* new FeatureEvidenceError({ reason: "unavailable" });
        const reference = { ...source.linkKey, projectId: scope.projectId, allowStale: false };
        // Provider I/O must run outside the read-only transaction. The local revision also
        // detects an unlink/move that was reversed while the provider request was in flight.
        const result = yield* Effect.result(
          Effect.gen(function* () {
            switch (query.part) {
              case "detail": {
                const value = yield* pullRequests.value.detail(reference);
                return {
                  part: "detail" as const,
                  observedAt: yield* observedAt(value.observedAt),
                  head: reportedRevision(value.headSha),
                  base: reportedRevision(value.checksRevisions?.baseSha),
                  value,
                };
              }
              case "activity": {
                const {
                  nextRemarks,
                  remarksReadAt: _remarksReadAt,
                  activityObservedAt,
                  ...value
                } = yield* pullRequests.value.activity(reference);
                return {
                  part: "activity" as const,
                  observedAt: yield* observedAt(activityObservedAt),
                  value: {
                    ...value,
                    commentsTruncated: value.commentsTruncated || nextRemarks !== undefined,
                  },
                };
              }
              case "checks": {
                const checks = yield* pullRequests.value.checks(reference);
                if (checks === null)
                  return {
                    part: "checks" as const,
                    observedAt: yield* observedAt(undefined),
                    head: unknownRevision,
                    currentHead: unknownRevision,
                    headCurrency: "unknown" as const,
                    base: unknownRevision,
                    value: null,
                  };
                // The base service seeds checks with the PR detail's head: that is the current
                // head, not proof of the commit the checks ran on. Only the checks reply's own
                // revisions name that commit.
                const { headSha, ...rest } = checks;
                const head = reportedRevision(checks.revisions?.targetSha);
                const currentHead = reportedRevision(headSha);
                const value = head._tag === "reported" ? { ...rest, headSha: head.sha } : rest;
                return {
                  part: "checks" as const,
                  observedAt: yield* observedAt(checks.observedAt),
                  head,
                  currentHead,
                  headCurrency:
                    head._tag === "unknown" || currentHead._tag === "unknown"
                      ? ("unknown" as const)
                      : head.sha === currentHead.sha
                        ? ("current" as const)
                        : ("superseded" as const),
                  base: reportedRevision(checks.revisions?.baseSha),
                  value,
                };
              }
            }
          }).pipe(
            Effect.tapError((error) =>
              Effect.logDebug("Linked pull request evidence unavailable", {
                errorType: error._tag,
              }),
            ),
            Effect.mapError(() => new FeatureEvidenceError({ reason: "unavailable" })),
          ),
        );
        const observed = yield* read(false, (snapshot) =>
          Effect.gen(function* () {
            const revision = yield* events.linkedPullRequestRevision(scope);
            if (
              revision !== source.revision ||
              snapshot.projectArchived ||
              snapshot.threadArchived ||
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
            const evidence = {
              revision: OrchestrationEventStore.evidenceRevision(revision, "linked-pr"),
              linkKey: source.linkKey,
              ...value,
            };
            return yield* decodeLinkedPullRequest(evidence);
          }),
        );
        return observed;
      }),
      query: Effect.fn("FeatureEvidence.query")(function* (input) {
        const query = yield* decodeQuery(input).pipe(asInvalidEvidence("invalid-input"));
        if (query.messageMetadata === true && query.kind !== "message")
          return yield* new FeatureEvidenceError({ reason: "invalid-input" });
        if (
          (query.kind === "thread" && version === "1") ||
          (executionKinds.has(query.kind) && version !== "3") ||
          ((query.activeOnly === true ||
            query.turnItemFilter !== undefined ||
            query.messageMetadata === true) &&
            version !== "3")
        )
          return yield* new FeatureEvidenceError({ reason: "undeclared" });
        if (
          (kindsWithoutRun.has(query.kind) && query.runId !== undefined) ||
          (kindsWithoutActiveStatus.has(query.kind) && query.activeOnly === true) ||
          (query.turnItemFilter !== undefined && query.kind !== "turn-item") ||
          (query.messageMetadata === true && query.revision === undefined)
        )
          return yield* new FeatureEvidenceError({ reason: "invalid-input" });
        const cursor =
          query.cursor === undefined
            ? undefined
            : yield* decodeCursor(query.cursor).pipe(asInvalidEvidence("invalid-input"));
        if (
          cursor !== undefined &&
          (cursor.scope.environmentId !== scope.environmentId ||
            cursor.scope.projectId !== scope.projectId ||
            cursor.scope.threadId !== scope.threadId ||
            cursor.kind !== query.kind ||
            cursor.runId !== (query.runId ?? null) ||
            cursor.activeOnly !== query.activeOnly ||
            cursor.turnItemFilter !== query.turnItemFilter ||
            cursor.messageMetadata !== query.messageMetadata ||
            (query.revision !== undefined && query.revision !== cursor.revision))
        )
          return yield* new FeatureEvidenceError({ reason: "invalid-input" });
        yield* saveSteps({
          boundToSnapshot: cursor !== undefined || query.revision !== undefined,
        });
        return yield* readEvidence(query.kind)(false, (snapshot) =>
          Effect.gen(function* () {
            if (
              (cursor?.revision ?? query.revision ?? snapshot.revision) !== snapshot.revision ||
              (cursor !== undefined &&
                (cursor.prunedThrough !== snapshot.prunedThrough ||
                  cursor.coveredAfter !== snapshot.coveredAfter))
            )
              return yield* new FeatureEvidenceError({ reason: "stale" });
            const filters = {
              ...(query.activeOnly === undefined ? {} : { activeOnly: query.activeOnly }),
              ...(query.turnItemFilter === undefined
                ? {}
                : { turnItemFilter: query.turnItemFilter }),
            };
            const selection = {
              threadId: scope.threadId,
              ...(query.runId === undefined ? {} : { runId: query.runId }),
              ...(cursor === undefined ? {} : { afterId: cursor.afterId }),
              limit: query.limit + 1,
            };
            const rows = query.messageMetadata
              ? yield* readMessageMetadata(selection)
              : yield* readEvidenceRecords({
                  ...selection,
                  kind: query.kind,
                  ...filters,
                });
            const items = rows.slice(0, query.limit);
            const last = items.at(-1);
            const more = rows.length > query.limit;
            const nextCursor =
              more && last !== undefined
                ? yield* encodeCursor({
                    scope,
                    revision: snapshot.revision,
                    prunedThrough: snapshot.prunedThrough,
                    coveredAfter: snapshot.coveredAfter,
                    kind: query.kind,
                    runId: query.runId ?? null,
                    ...filters,
                    ...(query.messageMetadata ? { messageMetadata: query.messageMetadata } : {}),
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
      ...(version === "3" && latestCompaction ? { readLatestCompaction } : {}),
      readRecord: Effect.fn("FeatureEvidence.readRecord")(function* (input) {
        const query = yield* decodeRecordQuery(input).pipe(asInvalidEvidence("invalid-input"));
        yield* requireRecordKind(query.kind);
        return yield* readEvidence(query.kind)(false, (snapshot) =>
          Effect.gen(function* () {
            if (query.revision !== snapshot.revision)
              return yield* new FeatureEvidenceError({ reason: "stale" });
            const record = yield* readEvidenceRecord({
              ...query,
              threadId: scope.threadId,
              includeRecordRevision: version === "3" && query.kind === "turn-item",
            });
            if (record === null) return yield* new FeatureEvidenceError({ reason: "not-found" });
            if (query.offset > record.characters)
              return yield* new FeatureEvidenceError({ reason: "invalid-input" });
            const nextOffset = query.offset + record.readCharacters;
            const more = nextOffset < record.characters;
            return yield* decodeRecord({
              revision: snapshot.revision,
              encoding: "orchestration-v2-json",
              ...(record.recordRevision === undefined
                ? {}
                : { recordRevision: record.recordRevision }),
              json: record.json,
              characters: record.characters,
              nextOffset: more ? nextOffset : null,
              completeness: more ? "more" : "complete",
            });
          }),
        );
      }),
      readRecords: Effect.fn("FeatureEvidence.readRecords")(function* (input) {
        const query = yield* decodeRecordsQuery(input).pipe(asInvalidEvidence("invalid-input"));
        yield* requireRecordKind(query.kind);
        const ids = [...new Set(query.ids)];
        return yield* readEvidence(query.kind)(false, (snapshot) =>
          Effect.gen(function* () {
            if (query.revision !== snapshot.revision)
              return yield* new FeatureEvidenceError({ reason: "stale" });
            const rows = yield* readEvidenceRecordBatch({
              kind: query.kind,
              ids,
              threadId: scope.threadId,
              includeRecordRevision: version === "3" && query.kind === "turn-item",
            });
            const found = new Map(rows.map((row) => [row.id, row]));
            const omittedReason = (id: string) => {
              const row = found.get(id);
              if (row === undefined) return "not-found";
              if (row.json !== null) return undefined;
              return row.characters > FEATURE_EVIDENCE_RECORDS_MAX_CHARACTERS
                ? "too-large"
                : "budget";
            };
            return yield* decodeRecords({
              revision: snapshot.revision,
              records: rows.flatMap(({ json, ...row }) =>
                json === null ? [] : [{ ...row, json }],
              ),
              omitted: ids.flatMap((id) => {
                const reason = omittedReason(id);
                return reason === undefined ? [] : [{ id, reason }];
              }),
            });
          }),
        );
      }),
      readChanges: Effect.fn("FeatureEvidence.readChanges")(function* (input) {
        const query = yield* decodeChangesQuery(input).pipe(asInvalidEvidence("invalid-input"));
        yield* saveSteps({ boundToSnapshot: query.throughSequence !== undefined });
        const observed = yield* read(true, (snapshot) =>
          Effect.gen(function* () {
            const throughSequence = query.throughSequence ?? snapshot.watermark;
            if (throughSequence > snapshot.watermark || query.afterSequence > throughSequence)
              return yield* new FeatureEvidenceError({ reason: "invalid-input" });
            const { prunedThrough: prunedThroughSequence, coveredAfter } = snapshot;
            const requiresResync =
              query.afterSequence < Math.max(prunedThroughSequence, coveredAfter);
            const rows = requiresResync
              ? []
              : yield* events.readScopeChanges({
                  ...scope,
                  afterSequence: query.afterSequence,
                  throughSequence,
                  limit: query.limit + 1,
                  ...(version === "3" ? { includeExecutionInvalidations: true as const } : {}),
                });
            const items = rows.slice(0, query.limit);
            const more = !requiresResync && rows.length > query.limit;
            const page = yield* decodeChanges({
              items,
              nextSequence: more
                ? items.at(-1)!.sequence
                : requiresResync
                  ? query.afterSequence
                  : throughSequence,
              throughSequence,
              prunedThroughSequence,
              completeness: requiresResync ? "resync-required" : more ? "more" : "complete",
            });
            return { page, revision: snapshot.revision };
          }),
        );
        const observer = yield* Effect.serviceOption(EvidenceChangeObservation);
        if (Option.isSome(observer)) observer.value.record({ scope, revision: observed.revision });
        return observed.page;
      }),
    });
  };
  return FeatureEvidenceHost.of({
    bind,
    bindProject: ({
      projectId,
      workspaceAccess,
      workerId,
      version = "1",
      latestCompaction = false,
      isCurrent,
      awaitClosed = Effect.never,
    }) => {
      const current = Effect.gen(function* () {
        if (!(yield* isCurrent)) return yield* new FeatureEvidenceError({ reason: "stale" });
        const project = yield* projects.get(projectId);
        if (Option.isNone(project))
          return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
      }).pipe(mapEvidenceError);
      return FeatureProjectEvidence.of({
        awaitChange: Effect.fn("FeatureProjectEvidence.awaitChange")(function* (input) {
          const cursor = yield* decodeProjectCursorText(input).pipe(
            Effect.flatMap(decodeProjectCursor),
            asInvalidEvidence("invalid-input"),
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
          if (cursor.metadataVersion !== PROJECT_CURSOR_METADATA_VERSION)
            return yield* new FeatureEvidenceError({ reason: "stale" });
          const { prunedThrough, coveredAfter } = cursor;
          const execution =
            version === "2" &&
            cursor.evidenceVersion === "2" &&
            prunedThrough !== undefined &&
            coveredAfter !== undefined
              ? { prunedThrough, coveredAfter }
              : undefined;
          if (version === "2" && execution === undefined)
            return yield* new FeatureEvidenceError({ reason: "stale" });
          // A worker must not sleep through a step until the window ends. Saving it wakes its project.
          const saveEachStep = ProgressBuffer.awaitStep(sql).pipe(
            Effect.andThen(ProgressBuffer.flushSteps(sql)),
            Effect.forever,
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not save a step for a waiting plugin", { cause }).pipe(
                Effect.andThen(Effect.never),
              ),
            ),
          );
          const change = yield* events
            .awaitProjectChange({
              projectId,
              afterSequence: cursor.afterSequence,
              ...(execution === undefined ? {} : { execution }),
            })
            .pipe(
              Effect.raceFirst(saveEachStep),
              Effect.raceFirst(
                awaitClosed.pipe(
                  Effect.andThen(Effect.fail(new FeatureEvidenceError({ reason: "stale" }))),
                ),
              ),
            );
          if (change === "stale") return yield* new FeatureEvidenceError({ reason: "stale" });
          if (change === "ahead")
            return yield* new FeatureEvidenceError({ reason: "invalid-input" });
          yield* current;
        }, mapEvidenceError),
        thread: Effect.fn("FeatureProjectEvidence.thread")(function* (input) {
          const threadId = yield* decodeThreadId(input).pipe(asInvalidEvidence("invalid-input"));
          yield* current;
          const evidence = bind({
            scope: { environmentId, projectId, threadId },
            isCurrent,
            version: version === "2" ? "3" : "2",
            latestCompaction,
            ...(workspaceAccess && { workspaceAccess }),
          });
          // Thread history belongs to this project even if its former checkout is now withheld.
          if (workspaceAccess) {
            const thread = yield* projections.findThread(threadId).pipe(mapEvidenceError);
            if (!thread || thread.projectId !== projectId || thread.deletedAt !== null)
              return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
            yield* current;
          } else yield* evidence.readWorkspace;
          return evidence;
        }),
        readChanges: Effect.fn("FeatureProjectEvidence.readChanges")(function* (input) {
          const query = yield* decodeProjectQuery(input).pipe(asInvalidEvidence("invalid-input"));
          const cursor =
            query.cursor === undefined
              ? undefined
              : yield* decodeProjectCursor(query.cursor).pipe(asInvalidEvidence("invalid-input"));
          if (
            cursor !== undefined &&
            (cursor.environmentId !== environmentId ||
              cursor.projectId !== projectId ||
              cursor.workerId !== workerId ||
              (version === "1" && cursor.evidenceVersion !== undefined))
          )
            return yield* new FeatureEvidenceError({ reason: "invalid-input" });
          if (savesStepsFirst({ boundToSnapshot: cursor?.throughSequence != null }))
            yield* ProgressBuffer.flushSteps(sql).pipe(mapEvidenceError);
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* current;
                const pruned = yield* events.prunedThroughSequence;
                const coveredAfter =
                  version === "2" ? yield* events.executionEvidenceCoveredAfter : 0;
                const watermark = Math.max(pruned, yield* events.latestEvidenceSequence);
                const through = cursor?.throughSequence ?? watermark;
                if (through > watermark || (cursor !== undefined && cursor.afterSequence > through))
                  return yield* new FeatureEvidenceError({ reason: "invalid-input" });
                const page =
                  cursor === undefined ||
                  cursor.metadataVersion !== PROJECT_CURSOR_METADATA_VERSION ||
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
                        ...(cursor.afterThreadId !== undefined
                          ? { afterThreadId: cursor.afterThreadId }
                          : {}),
                      });
                const resync =
                  page === undefined ||
                  page.resync ||
                  (version === "2" &&
                    cursor?.prunedThrough !== pruned &&
                    !page.more &&
                    page.items.length === 0);
                const acknowledgedFloor = resync ? pruned : cursor?.prunedThrough;
                return yield* decodeProjectChanges({
                  items: resync ? [] : page.items,
                  watermark: resync ? watermark : through,
                  completeness: resync ? "resync-required" : page.more ? "more" : "complete",
                  cursor: yield* encodeProjectCursor({
                    environmentId,
                    projectId,
                    workerId,
                    metadataVersion: PROJECT_CURSOR_METADATA_VERSION,
                    afterSequence: resync ? watermark : page.nextSequence,
                    throughSequence: !resync && page.more ? through : null,
                    ...(version === "2"
                      ? {
                          evidenceVersion: "2" as const,
                          coveredAfter,
                          ...(acknowledgedFloor !== undefined
                            ? { prunedThrough: acknowledgedFloor }
                            : {}),
                        }
                      : {}),
                    ...(!resync && page.nextThreadId !== undefined
                      ? { afterThreadId: page.nextThreadId }
                      : {}),
                  }),
                });
              }),
            )
            .pipe(
              NodeSqliteClient.readOnly,
              Effect.tap(() => current),
              mapEvidenceError,
              Effect.map(freezeDecodedInput),
            );
        }),
      });
    },
  });
});

export const layer = Layer.effect(FeatureEvidenceHost, make).pipe(Layer.provide(NodePath.layer));
