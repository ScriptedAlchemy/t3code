import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import {
  CheckpointId,
  CheckpointScopeId,
  EnvironmentId,
  NodeId,
  EventId,
  GuestMessageId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2ProviderThreadJson,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  FeatureEvidenceError,
  FeatureEvidenceRecord,
} from "@t3tools/plugin-api/feature-evidence";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeDynamicToolItem,
  makeRun,
  makeTurnItem,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";
import {
  FeatureProjectRepositoryError,
  type WorkspaceAccess,
} from "./FeatureProjectRepositories.ts";

const scope = {
  environmentId: EnvironmentId.make("evidence-environment"),
  projectId: ProjectId.make("evidence-project"),
  threadId: ThreadId.make("evidence-thread"),
};
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const runId = RunId.make("evidence-run");
const providerInstanceId = ProviderInstanceId.make("evidence-provider");
const decodeMessage = Schema.decodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeThread = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2AppThreadJson));
const thread = (id = scope.threadId): OrchestrationV2AppThread => ({
  id,
  projectId: scope.projectId,
  title: "Evidence thread",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "fixture" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  linkedPullRequest: {
    projectId: scope.projectId,
    repository: "example/repo",
    number: 7,
    url: "https://github.com/example/repo/pull/7",
  },
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
});
const message = (
  id: string,
  text: string,
  threadId = scope.threadId,
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(id),
  createdBy: "agent",
  creationSource: "provider",
  threadId,
  runId,
  nodeId: null,
  role: "assistant",
  text,
  attachments: [],
  streaming: false,
  createdAt: now,
  updatedAt: now,
});
const event = <T extends Pick<OrchestrationV2DomainEvent, "type" | "payload">>(
  id: string,
  input: T,
) => ({
  id: EventId.make(id),
  threadId: scope.threadId,
  occurredAt: now,
  ...input,
});

const stores = Layer.mergeAll(
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  OrchestrationEventStore.layer,
);
const hostLayer = FeatureEvidenceHost.layer.pipe(
  Layer.provideMerge(stores),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(scope.environmentId),
    }),
  ),
);
const layer = hostLayer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const commit = Effect.fn("EvidenceTest.commit")(function* (
  changes: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const stored = yield* sql.withTransaction(
    Effect.gen(function* () {
      const stored = yield* events.appendAgentEvents({ events: changes });
      for (const change of changes) yield* projections.apply(change);
      return stored;
    }),
  );
  yield* events.publishCommitted(stored);
});

const createProject = Effect.fn("EvidenceTest.createProject")(function* (
  projectId: ProjectId,
  workspaceRoot = "/workspace/project",
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const project = yield* events.appendProjectEvent({
    eventId: EventId.make(`created:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    occurredAt: DateTime.formatIso(now),
    type: "project.created",
    payload: {
      projectId,
      title: "Evidence project",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(now),
      updatedAt: DateTime.formatIso(now),
    },
  });
  yield* projects.apply(project);
});

const seed = Effect.gen(function* () {
  yield* createProject(scope.projectId);
  yield* commit([
    {
      ...event("thread-created", { type: "thread.created", payload: thread() }),
      type: "thread.created",
      payload: thread(),
    },
  ]);
});

const setCoverageFloor = Effect.fn("EvidenceTest.setCoverageFloor")(function* (
  name: string,
  sequence: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
    VALUES (${name}, 1, ${sequence}, ${DateTime.formatIso(now)})
    ON CONFLICT (projection_name) DO UPDATE SET last_sequence = excluded.last_sequence`;
});

const provider = (id: string): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make(id),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId,
  providerSessionId: null,
  appThreadId: null,
  ownerNodeId: null,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "active",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
});
const encodeProvider = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJson),
);
// The ProjectionStore writer for migration 150 is delivered separately.
const storeProvider = Effect.fn("EvidenceTest.storeProvider")(function* (
  record: OrchestrationV2ProviderThread,
  owner: ThreadId,
  invalidated: ReadonlyArray<ThreadId>,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const writes = yield* events.appendAgentEvents({
        events: [
          {
            id: EventId.make(`provider:${record.id}:${DateTime.formatIso(record.updatedAt)}`),
            threadId: sourceThreadId,
            type: "provider-thread.updated",
            payload: record,
            occurredAt: record.updatedAt,
          },
        ],
      });
      const sequence = writes[0]!.sequence;
      const json = yield* encodeProvider(record);
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, provider, status, updated_at, payload_json, evidence_owner_thread_id)
      VALUES (${record.id}, ${record.driver}, ${record.status}, ${DateTime.formatIso(record.updatedAt)}, ${json}, ${owner})
      ON CONFLICT (provider_thread_id) DO UPDATE SET payload_json = excluded.payload_json,
        updated_at = excluded.updated_at, status = excluded.status,
        evidence_owner_thread_id = excluded.evidence_owner_thread_id`;
      for (const id of invalidated) {
        yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence)
        VALUES (${id}, ${sequence})
        ON CONFLICT (thread_id) DO UPDATE SET sequence = excluded.sequence`;
      }
    }),
  );
});
const sourceThreadId = ThreadId.make("source-stream");
const createSourceThread = commit([
  {
    id: EventId.make("source-created"),
    threadId: sourceThreadId,
    occurredAt: now,
    type: "thread.created",
    payload: thread(sourceThreadId),
  },
]);

describe("scope-bound canonical feature evidence", () => {
  it.live("verifies saved bytes only in the authorized physical checkout", () =>
    Effect.gen(function* () {
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcs = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-file-evidence-" });
      const root = path.join(temp, "root");
      const sibling = path.join(temp, "sibling");
      const file = "same.txt";
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        vcs.run({ operation: "EvidenceTest.git", command: "git", cwd, args });
      yield* fs.makeDirectory(root);
      yield* git(root, ["init"]);
      yield* fs.writeFileString(path.join(root, file), "same bytes");
      yield* git(root, ["add", file]);
      yield* git(root, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "base",
      ]);
      yield* git(root, ["worktree", "add", "--detach", sibling]);
      const blobOid = (yield* git(root, ["hash-object", "--no-filters", file])).stdout.trim();

      const other = ThreadId.make("checkpoint-sibling");
      const ownerScopeId = (id: ThreadId) => CheckpointScopeId.make(`checkpoint:${id}`);
      const nodeId = NodeId.make("checkpoint-test");
      const threadEvents = (id: ThreadId, cwd: string) => [
        {
          ...event(`thread:${id}`, {
            type: "thread.created",
            payload: { ...thread(id), worktreePath: cwd },
          }),
          threadId: id,
        },
        {
          ...event(`scope:${id}`, {
            type: "checkpoint-scope.created",
            payload: {
              id: ownerScopeId(id),
              threadId: id,
              runId: null,
              nodeId,
              parentScopeId: null,
              providerThreadId: null,
              kind: "root_run",
              ordinalWithinParent: 0,
              advancesAppRunCount: true,
              cwd,
              createdAt: now,
            },
          }),
          threadId: id,
        },
      ];
      yield* createProject(scope.projectId, root);
      yield* commit([...threadEvents(scope.threadId, root), ...threadEvents(other, sibling)]);

      const recordEvent = (checkpoint: OrchestrationV2Checkpoint) => ({
        ...event(`capture:${checkpoint.id}:${DateTime.formatIso(checkpoint.capturedAt)}`, {
          type: "checkpoint.captured",
          payload: checkpoint,
        }),
        threadId: checkpoint.threadId,
      });
      const capture = Effect.fnUntraced(function* (
        id: ThreadId,
        cwd: string,
        ordinal: number,
        capturedAt = now,
      ) {
        const scopeId = ownerScopeId(id);
        const ref = yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: ordinal });
        let treeObservation: OrchestrationV2Checkpoint["treeObservation"];
        yield* driver.checkpoints.captureCheckpoint({
          cwd,
          checkpointRef: ref,
          onTreeObservation: (value) => {
            treeObservation = { ...value, projectId: scope.projectId };
          },
        });
        if (!treeObservation) return yield* Effect.die("capture did not record tree provenance");
        const checkpoint = {
          id: CheckpointId.make(`capture:${id}:${ordinal}`),
          threadId: id,
          scopeId,
          runId: null,
          nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: ordinal,
          appRunOrdinal: null,
          ref,
          status: "ready",
          files: [],
          capturedAt,
          treeObservation,
        } satisfies OrchestrationV2Checkpoint;
        yield* commit([recordEvent(checkpoint)]);
        return checkpoint;
      });
      const bind = (checkpointFileVersions: boolean) =>
        host.bind({ scope, version: "3", checkpointFileVersions, isCurrent: Effect.succeed(true) });
      const evidence = bind(true);
      const readVersion = Effect.fnUntraced(function* (oid = blobOid) {
        const { revision } = yield* evidence.readWorkspace;
        const { binding } = yield* evidence.readCheckoutIdentity!(revision);
        return yield* evidence.readCheckpointFileVersion!({
          revision,
          checkoutBinding: binding,
          path: file,
          blobOid: oid,
        });
      });

      yield* capture(other, sibling, 1);
      expect(bind(false).readCheckpointFileVersion).toBeUndefined();
      expect(yield* readVersion()).toEqual({ _tag: "no-match" });
      const first = yield* capture(scope.threadId, root, 1);
      const match = yield* readVersion();
      expect(match).toMatchObject({
        _tag: "match",
        capturedAt: DateTime.formatIso(first.capturedAt),
      });

      yield* fs.writeFileString(path.join(root, file), "changed bytes");
      const changedOid = (yield* git(root, ["hash-object", "--no-filters", file])).stdout.trim();
      expect(yield* readVersion(changedOid)).toEqual({ _tag: "no-match" });
      const changed = yield* capture(scope.threadId, root, 2, DateTime.add(now, { seconds: 1 }));
      const refs = yield* Effect.forEach(
        Array.from({ length: 26 }, (_, index) => index + 3),
        (ordinal) =>
          checkpointRefForScopeOrdinal({ scopeId: changed.scopeId, ordinalWithinScope: ordinal }),
      );
      yield* commit(
        refs.map((ref, index) =>
          recordEvent({
            ...changed,
            ref,
            id: CheckpointId.make(ref),
            ordinalWithinScope: index + 3,
            capturedAt: DateTime.add(now, { seconds: index + 2 }),
          }),
        ),
      );
      yield* vcs.run({
        operation: "EvidenceTest.createCheckpointRefs",
        command: "git",
        cwd: root,
        args: ["update-ref", "--stdin"],
        stdin: refs.map((ref) => `create ${ref} ${changed.treeObservation.commit}\n`).join(""),
      });
      expect(yield* readVersion()).toEqual(match);
      const refreshed = yield* capture(scope.threadId, root, 1, DateTime.add(now, { seconds: 60 }));
      const recaptured = yield* readVersion(changedOid);
      expect(recaptured).toMatchObject({
        _tag: "match",
        capturedAt: DateTime.formatIso(refreshed.capturedAt),
      });
      expect(recaptured).not.toEqual(match);
      expect(yield* readVersion()).toEqual({ _tag: "no-match" });
      yield* git(root, ["update-ref", "-d", first.ref]);
      expect(yield* readVersion()).toEqual({ _tag: "partial" });

      const { revision } = yield* evidence.readWorkspace;
      const { binding } = yield* evidence.readCheckoutIdentity!(revision);
      const query = { revision, checkoutBinding: binding, path: file, blobOid: changedOid };
      const invalid = yield* Effect.flip(
        evidence.readCheckpointFileVersion!({ ...query, path: "../same.txt" }),
      );
      expect(invalid.reason).toBe("invalid-input");
      const arbitraryRef = { ...query, ref: first.ref };
      expect((yield* Effect.flip(evidence.readCheckpointFileVersion!(arbitraryRef))).reason).toBe(
        "invalid-input",
      );
      const overBudget = Array.from({ length: 64 }, (_, index) =>
        recordEvent({
          ...changed,
          id: CheckpointId.make(`extra:${index}`),
          ordinalWithinScope: index + 29,
          capturedAt: DateTime.add(now, { seconds: index + 100 }),
          // Missing retained evidence is enough for partial coverage. None of these records
          // can supply a match for the changed bytes with a mismatched ref.
        }),
      );
      yield* commit(overBudget);
      expect(yield* evidence.readCheckpointFileVersion!(query)).toEqual({ _tag: "stale" });
      expect(yield* readVersion(changedOid)).toEqual({ _tag: "partial" });

      const displaced = path.join(temp, "displaced");
      const stale = yield* Effect.gen(function* () {
        const replacingHost = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const siblingEvidence = replacingHost.bind({
          scope: { ...scope, threadId: other },
          version: "3",
          checkpointFileVersions: true,
          isCurrent: Effect.succeed(true),
        });
        const { revision } = yield* siblingEvidence.readWorkspace;
        const { binding } = yield* siblingEvidence.readCheckoutIdentity!(revision);
        return yield* siblingEvidence.readCheckpointFileVersion!({
          revision,
          checkoutBinding: binding,
          path: file,
          blobOid,
        });
      }).pipe(
        Effect.provide(Layer.fresh(FeatureEvidenceHost.layer)),
        Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(scope.environmentId),
        }),
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            vcs.run(input).pipe(
              Effect.tap(() =>
                input.args.includes("ls-tree")
                  ? Effect.gen(function* () {
                      yield* fs.rename(sibling, displaced);
                      yield* fs.makeDirectory(sibling);
                      yield* fs.copyFile(path.join(displaced, ".git"), path.join(sibling, ".git"));
                      yield* fs.copyFile(path.join(displaced, file), path.join(sibling, file));
                    }).pipe(Effect.orDie)
                  : Effect.void,
              ),
            ),
        }),
      );
      expect(yield* fs.exists(displaced)).toBe(true);
      expect(stale).toEqual({ _tag: "stale" });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layer.pipe(
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("reads the current workspace across a message but refuses a worktree move", () =>
    Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const services = yield* Effect.context<
        | SqlClient.SqlClient
        | OrchestrationEventStore.OrchestrationEventStore
        | ProjectionStore.ProjectionStoreV2
      >();
      const binding = { scope, version: "3", isCurrent: Effect.succeed(true) } as const;
      const duringVerification = (change: OrchestrationV2DomainEvent) =>
        host.bind({
          ...binding,
          workspaceAccess: () =>
            Effect.succeed({
              checkout: undefined,
              verify: commit([change]).pipe(Effect.provideContext(services), Effect.orDie),
            }),
        });
      const evidence = host.bind(binding);
      const before = yield* evidence.readWorkspace;
      const updated = yield* duringVerification(
        event("incoming", { type: "message.updated", payload: message("live", "new text") }),
      ).readWorkspace;
      expect(updated.revision).not.toBe(before.revision);
      expect(updated).toEqual(yield* evidence.readWorkspace);

      const pinned = duringVerification(
        event("next", { type: "message.updated", payload: message("next", "another message") }),
      );
      const page = pinned.query({ kind: "thread", revision: updated.revision, limit: 1 });
      expect((yield* Effect.flip(page)).reason).toBe("stale");

      const moving = duringVerification(
        event("moved", {
          type: "thread.metadata-updated",
          payload: { ...thread(), worktreePath: "/workspace/other" },
        }),
      );
      expect((yield* Effect.flip(moving.readWorkspace)).reason).toBe("unavailable");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads the latest compaction status at one authorized revision", () =>
    Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const binding = { scope, version: "3", isCurrent: Effect.succeed(true) } as const;
      expect(host.bind(binding).readLatestCompaction).toBeUndefined();
      const evidence = host.bind({ ...binding, latestCompaction: true });
      const read = evidence.readLatestCompaction!;
      const revision = evidence.readWorkspace.pipe(Effect.map((workspace) => workspace.revision));
      const initial = yield* revision;
      expect(yield* read({ revision: initial })).toEqual({ _tag: "absent", revision: initial });

      const owner = provider("compaction-owner");
      const run = makeRun(scope.threadId, runId, now, {
        providerInstanceId,
        providerThreadId: owner.id,
        modelSelection: thread().modelSelection,
      });
      yield* commit([
        event("compaction-owner", {
          type: "provider-thread.updated",
          payload: { ...owner, appThreadId: scope.threadId },
        }),
        event("compaction-run", { type: "run.updated", payload: run }),
      ]);
      const at = (offset: number) => DateTime.add(now, { seconds: offset });
      const compaction = (
        eventId: string,
        index: number,
        status: OrchestrationV2TurnItemStatus,
        updatedAt: DateTime.Utc,
      ) => ({
        ...event(eventId, {
          type: "turn-item.updated",
          payload: {
            id: TurnItemId.make(`compaction-${String(index).padStart(3, "0")}`),
            threadId: scope.threadId,
            runId,
            nodeId: null,
            providerThreadId: owner.id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index + 1,
            status,
            title: null,
            startedAt: now,
            completedAt: status === "running" ? null : updatedAt,
            updatedAt,
            type: "compaction",
            driver: ProviderDriverKind.make("codex"),
            summary: "Private provider summary",
          },
        }),
        occurredAt: updatedAt,
      });
      const latestTime = at(101);
      yield* commit(
        Array.from({ length: 101 }, (_, index) =>
          compaction(
            `initial-compaction-${index}`,
            index,
            index === 49 ? "running" : "completed",
            index === 49 ? latestTime : at(100 - index),
          ),
        ),
      );
      const running = yield* revision;
      const observed = {
        _tag: "observed",
        revision: running,
        status: "running",
        updatedAt: DateTime.formatIso(latestTime),
        providerInstanceId: null,
      };
      expect(yield* read({ revision: running })).toEqual(observed);
      const history = yield* evidence.query({
        kind: "turn-item",
        turnItemFilter: "compactions",
        limit: 100,
        revision: running,
      });
      expect(history.completeness).toBe("more");
      expect(history.items[0]?.id).toBe("compaction-000");
      expect(history.items.at(-1)?.id).toBe("compaction-099");

      yield* commit([
        compaction("completed-in-place", 49, "completed", latestTime),
        compaction("same-status-tie", 0, "completed", latestTime),
      ]);
      expect((yield* read({ revision: running }).pipe(Effect.flip)).reason).toBe("stale");
      const completed = yield* revision;
      expect(yield* read({ revision: completed })).toEqual({
        ...observed,
        revision: completed,
        status: "completed",
      });

      const nextInstance = ProviderInstanceId.make("new-provider");
      const modelSelection = { instanceId: nextInstance, model: "fixture" };
      const switched = {
        ...thread(),
        updatedAt: latestTime,
        providerInstanceId: nextInstance,
        modelSelection,
      };
      yield* commit([
        event("provider-switched", { type: "thread.provider-switched", payload: switched }),
        event("run-switched", {
          type: "run.updated",
          payload: { ...run, providerInstanceId: nextInstance, modelSelection },
        }),
      ]);
      const worker = host.bindProject({
        projectId: scope.projectId,
        workerId: "latest-compaction",
        version: "2",
        isCurrent: Effect.succeed(true),
        latestCompaction: true,
      });
      const workerEvidence = yield* worker.thread(scope.threadId);
      const switchedRevision = yield* revision;
      expect(yield* workerEvidence.readLatestCompaction!({ revision: switchedRevision })).toEqual({
        ...observed,
        revision: switchedRevision,
        status: "completed",
        providerInstanceId: null,
      });

      yield* commit([compaction("conflicting-tie", 100, "failed", latestTime)]);
      const ambiguous = yield* revision;
      expect(yield* read({ revision: ambiguous })).toEqual({
        _tag: "ambiguous",
        revision: ambiguous,
        updatedAt: DateTime.formatIso(latestTime),
      });
      const outside = host.bind({
        ...binding,
        latestCompaction: true,
        scope: { ...scope, projectId: ProjectId.make("unauthorized-project") },
      });
      expect(
        (yield* outside.readLatestCompaction!({ revision: ambiguous }).pipe(Effect.flip)).reason,
      ).toBe("invalid-scope");
      const revoked = host.bind({
        ...binding,
        latestCompaction: true,
        isCurrent: Effect.succeed(false),
      });
      expect(
        (yield* revoked.readLatestCompaction!({ revision: ambiguous }).pipe(Effect.flip)).reason,
      ).toBe("stale");
      yield* commit([
        event("compaction-owner-deleted", {
          type: "thread.deleted",
          payload: { ...switched, deletedAt: latestTime },
        }),
      ]);
      expect((yield* read({ revision: yield* revision }).pipe(Effect.flip)).reason).toBe(
        "invalid-scope",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("versions the exact authorized turn-item body across reads and transfers", () =>
    Effect.gen(function* () {
      yield* createProject(scope.projectId);
      const sibling = ThreadId.make("evidence-sibling");
      yield* commit([
        event("created", { type: "thread.created", payload: thread() }),
        {
          ...event("sibling", { type: "thread.created", payload: thread(sibling) }),
          threadId: sibling,
        },
      ]);
      const itemId = TurnItemId.make("finished-tool");
      const tool = (id: string, output: string, threadId = scope.threadId) => ({
        ...event(id, {
          type: "turn-item.updated",
          payload: {
            id: itemId,
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: "echo fixture",
            output,
            exitCode: 0,
          },
        }),
        threadId,
      });
      yield* commit([tool("tool-original", "private")]);
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      let current = true;
      const evidence = host.bind({ scope, version: "3", isCurrent: Effect.sync(() => current) });
      const other = host.bind({
        scope: { ...scope, threadId: sibling },
        version: "3",
        isCurrent: Effect.succeed(true),
      });
      const query = { kind: "turn-item", turnItemFilter: "finished-tools", limit: 1 } as const;
      const before = yield* evidence.query(query);
      const row = before.items[0]!;
      expect(row.recordRevision).toBeTruthy();
      expect((yield* other.query(query)).items).toEqual([]);
      const chunk = { kind: "turn-item", id: itemId, offset: 0, limit: 32 } as const;
      expect(
        (yield* evidence.readRecord({ ...chunk, revision: before.revision })).recordRevision,
      ).toBe(row.recordRevision);

      yield* commit([
        event("append", { type: "message.updated", payload: message("after", "append") }),
      ]);
      const appended = yield* evidence.query(query);
      expect(appended.revision).not.toBe(before.revision);
      expect(appended.items).toEqual(before.items);
      yield* commit([tool("tool-edited", "removed")]);
      const edited = yield* evidence.query(query);
      expect(edited.items[0]).toMatchObject({
        id: row.id,
        runId: row.runId,
        characters: row.characters,
      });
      expect(edited.items[0]?.recordRevision).not.toBe(row.recordRevision);
      expect(
        (yield* evidence.readRecord({
          ...chunk,
          revision: edited.revision,
          offset: 32,
          limit: 8192,
        })).json,
      ).toContain("removed");
      expect(
        (yield* evidence.readRecord({ ...chunk, revision: appended.revision }).pipe(Effect.flip))
          .reason,
      ).toBe("stale");
      yield* commit([tool("tool-transferred", "removed", sibling)]);
      const moved = yield* other.query(query);
      expect(moved.items[0]?.recordRevision).toBeTruthy();
      expect(moved.items[0]?.recordRevision).not.toBe(edited.items[0]?.recordRevision);
      const remaining = yield* evidence.query(query);
      expect(remaining.items).toEqual([]);
      expect(
        (yield* evidence.readRecord({ ...chunk, revision: remaining.revision }).pipe(Effect.flip))
          .reason,
      ).toBe("not-found");
      current = false;
      expect((yield* evidence.query(query).pipe(Effect.flip)).reason).toBe("stale");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("pages message turn items before the limit within the authorized thread and run", () =>
    Effect.gen(function* () {
      yield* createProject(scope.projectId);
      const otherRun = RunId.make("other-run");
      const prompt = makeTurnItem(scope.threadId, TurnItemId.make("a-prompt"), now, {
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        runId,
        messageId: MessageId.make("prompt"),
        inputIntent: "turn_start",
        text: "prompt",
        attachments: [],
      });
      const answer = makeTurnItem(scope.threadId, TurnItemId.make("z-answer"), now, {
        type: "assistant_message",
        runId,
        ordinal: 513,
        status: "running",
        parentItemId: prompt.id,
        messageId: MessageId.make("answer"),
        phase: "commentary",
        text: "in progress",
        streaming: true,
      });
      yield* commit([
        threadCreatedEvent("created", thread()),
        threadCreatedEvent("other", thread(sourceThreadId)),
        turnItemUpdatedEvent("prompt", prompt),
        ...Array.from({ length: 511 }, (_, i) =>
          turnItemUpdatedEvent(
            `tool:${i}`,
            makeDynamicToolItem(scope.threadId, TurnItemId.make(`tool:${i}`), now, {
              runId,
              ordinal: i + 2,
            }),
          ),
        ),
        turnItemUpdatedEvent("other-run", {
          ...prompt,
          id: TurnItemId.make("b-run"),
          runId: otherRun,
        }),
        turnItemUpdatedEvent("other-thread", {
          ...prompt,
          id: TurnItemId.make("c-thread"),
          threadId: sourceThreadId,
        }),
        turnItemUpdatedEvent("answer", answer),
      ]);
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const isCurrent = Effect.succeed(true);
      const project = host.bindProject({
        projectId: scope.projectId,
        workerId: "summary",
        version: "2",
        isCurrent,
      });
      const evidence = yield* project.thread(scope.threadId);
      const query = { kind: "turn-item", turnItemFilter: "messages", runId, limit: 1 } as const;
      const all = yield* evidence.query({
        kind: "turn-item",
        turnItemFilter: "messages",
        limit: 4,
      });
      expect(all.items.map((row) => row.id)).toEqual([prompt.id, "b-run", answer.id]);
      const first = yield* evidence.query(query);
      expect(first.items.map((row) => row.id)).toEqual([prompt.id]);
      const next = { ...query, cursor: first.nextCursor! };
      const last = yield* evidence.query(next);
      expect(last.items.map((row) => row.id)).toEqual([answer.id]);
      expect(last.nextCursor).toBeNull();
      const record = yield* evidence.readRecord({
        kind: "turn-item",
        id: answer.id,
        revision: first.revision,
        offset: 0,
        limit: 8192,
      });
      expect(JSON.parse(record.json)).toMatchObject({
        parentItemId: prompt.id,
        phase: "commentary",
        status: "running",
        ordinal: 513,
      });
      for (const invalid of [
        { ...query, kind: "message" },
        { ...next, runId: otherRun },
        { ...next, turnItemFilter: "finished-tools" },
      ] as const) {
        expect((yield* Effect.flip(evidence.query(invalid))).reason).toBe("invalid-input");
      }
      const other = yield* project.thread(sourceThreadId);
      expect((yield* Effect.flip(other.query(next))).reason).toBe("invalid-input");
      const denied = host.bind({
        scope: { ...scope, projectId: ProjectId.make("foreign") },
        version: "3",
        isCurrent,
      });
      expect((yield* Effect.flip(denied.query(query))).reason).toBe("invalid-scope");
      const legacy = host.bind({ scope, version: "2", isCurrent });
      expect((yield* Effect.flip(legacy.query(query))).reason).toBe("undeclared");
      yield* commit([
        event("changed", { type: "message.updated", payload: message("new", "update") }),
      ]);
      expect((yield* Effect.flip(evidence.query(next))).reason).toBe("stale");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("pages revision-bound message provenance without transferring private fields", () =>
    Effect.gen(function* () {
      yield* seed;
      const sender = ThreadId.make("sending-thread");
      const remote = EnvironmentId.make("linked-environment");
      yield* commit([
        {
          id: EventId.make("sender-created"),
          threadId: sender,
          occurredAt: now,
          type: "thread.created",
          payload: { ...thread(sender), title: "private sender title" },
        },
      ]);
      const local = {
        ...message("message:a", "private body 🙂".repeat(2_000)),
        role: "user",
        creationSource: "mcp",
        senderThreadId: sender,
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make("private-attachment"),
            name: "private image.png",
            mimeType: "image/png",
            sizeBytes: 42,
          },
        ],
        context: {
          version: 1,
          guest: {
            guestMessageId: GuestMessageId.make("private-guest"),
            name: "private guest name",
            text: "private guest text",
          },
          records: [],
        },
      } satisfies OrchestrationV2ConversationMessage;
      const linked = {
        ...message("message:b", "private linked body"),
        role: "user",
        creationSource: "mcp",
        linkedSender: {
          environmentId: remote,
          threadId: sender,
          title: "private linked title",
        },
      } satisfies OrchestrationV2ConversationMessage;
      const unattributed = {
        ...message("message:c", `[T3 Code: the agent in T3 thread "${sender}" sent this message]`),
        createdBy: "user",
        creationSource: "web",
        role: "user",
        runId: null,
      } satisfies OrchestrationV2ConversationMessage;
      yield* commit(
        [local, linked, unattributed, message("message:ab", "foreign body", sender)].map(
          (payload) => ({
            id: EventId.make(`updated:${payload.id}`),
            threadId: payload.threadId,
            occurredAt: now,
            type: "message.updated",
            payload,
          }),
        ),
      );
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const isCurrent = Effect.succeed(true);
      const evidence = host.bind({ scope, version: "3", isCurrent });
      const { revision } = yield* evidence.readWorkspace;
      const query = { kind: "message", messageMetadata: true, revision, limit: 1 } as const;
      const first = yield* evidence.query(query);
      const second = yield* evidence.query({ ...query, cursor: first.nextCursor! });
      const third = yield* evidence.query({ ...query, cursor: second.nextCursor! });
      const legacy = yield* evidence.query({ kind: "message", limit: 3 });
      const common = { threadId: scope.threadId, role: "user", createdAt: DateTime.formatIso(now) };
      expect(first).toMatchObject({ revision, completeness: "more" });
      expect(second).toMatchObject({ revision, completeness: "more" });
      expect(third).toMatchObject({ revision, completeness: "complete", nextCursor: null });
      expect([first.items[0], second.items[0], third.items[0]]).toStrictEqual([
        {
          id: "message:a",
          runId,
          characters: expect.any(Number),
          message: { ...common, createdBy: "agent", creationSource: "mcp", senderThreadId: sender },
        },
        {
          id: "message:b",
          runId,
          characters: expect.any(Number),
          message: {
            ...common,
            createdBy: "agent",
            creationSource: "mcp",
            linkedSender: { environmentId: remote, threadId: sender },
          },
        },
        {
          id: "message:c",
          runId: null,
          characters: expect.any(Number),
          message: { ...common, createdBy: "user", creationSource: "web" },
        },
      ]);
      expect(legacy.items).toStrictEqual(
        [first, second, third].flatMap(({ items }) =>
          items.map(({ id, runId, characters }) => ({ id, runId, characters })),
        ),
      );
      expect(
        (yield* evidence.query({ ...query, runId, limit: 3 })).items.map(({ id }) => id),
      ).toEqual(["message:a", "message:b"]);
      expect((yield* evidence.query({ ...query, runId: RunId.make("absent-run") })).items).toEqual(
        [],
      );
      const legacyFirst = yield* evidence.query({ kind: "message", revision, limit: 1 });
      for (const invalid of [
        { ...query, kind: "run" as const },
        { kind: "message", messageMetadata: true, limit: 1 } as const,
        { ...query, cursor: legacyFirst.nextCursor! },
        { kind: "message", revision, limit: 1, cursor: first.nextCursor! } as const,
      ]) {
        expect((yield* evidence.query(invalid).pipe(Effect.flip)).reason).toBe("invalid-input");
      }
      const otherEvidence = host.bind({
        scope: { ...scope, threadId: sender },
        version: "3",
        isCurrent,
      });
      expect(
        (yield* otherEvidence.query({ ...query, cursor: first.nextCursor! }).pipe(Effect.flip))
          .reason,
      ).toBe("invalid-input");

      for (const version of ["1", "2"] as const) {
        const older = host.bind({ scope, version, isCurrent });
        expect((yield* older.query(query).pipe(Effect.flip)).reason).toBe("undeclared");
        expect((yield* older.query({ kind: "message", limit: 3 })).items).toEqual(legacy.items);
        const worker = host.bindProject({
          projectId: scope.projectId,
          workerId: "provenance",
          version,
          isCurrent,
        });
        const projectThread = yield* worker.thread(scope.threadId);
        if (version === "1") {
          expect((yield* projectThread.query(query).pipe(Effect.flip)).reason).toBe("undeclared");
        } else {
          expect(yield* projectThread.query(query)).toEqual(first);
        }
      }

      const correctedSender = ThreadId.make("corrected-sender");
      yield* commit([
        {
          id: EventId.make("message-provenance-edited"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "message.updated",
          payload: { ...local, senderThreadId: correctedSender },
        },
      ]);
      expect((yield* evidence.query(query).pipe(Effect.flip)).reason).toBe("stale");
      expect(
        (yield* evidence.query({ ...query, cursor: first.nextCursor! }).pipe(Effect.flip)).reason,
      ).toBe("stale");
      const refreshed = yield* evidence.readWorkspace;
      expect(
        (yield* evidence.query({ ...query, revision: refreshed.revision })).items[0]?.message,
      ).toMatchObject({ senderThreadId: correctedSender });
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "pages exact persisted sources and refuses mixed revisions, foreign ids and escaped cursors",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const foreignThreadId = ThreadId.make("foreign-thread");
        const large = message("message:b", "canonical output 🙂\n".repeat(2_000));
        yield* commit([
          {
            ...event("foreign-thread", {
              type: "thread.created",
              payload: thread(foreignThreadId),
            }),
            threadId: foreignThreadId,
            type: "thread.created",
            payload: thread(foreignThreadId),
          },
          {
            id: EventId.make("message-a"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: message("message:a", "first"),
          },
          {
            id: EventId.make("message-b"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: large,
          },
          {
            id: EventId.make("message-foreign"),
            threadId: foreignThreadId,
            occurredAt: now,
            type: "message.updated",
            payload: message("message:foreign", "private", foreignThreadId),
          },
          {
            id: EventId.make("run-created"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "run.created",
            payload: {
              id: runId,
              threadId: scope.threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "fixture" },
              providerThreadId: null,
              userMessageId: MessageId.make("message:a"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("answer"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "turn-item.updated",
            payload: {
              id: TurnItemId.make("answer"),
              threadId: scope.threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: large.id,
              phase: "final_answer",
              text: large.text,
              streaming: false,
            },
          },
        ]);
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        let current = true;
        const evidence = host.bind({ scope, version: "2", isCurrent: Effect.sync(() => current) });
        const threadPage = yield* evidence.query({ kind: "thread", limit: 1 });
        expect(threadPage.items).toMatchObject([{ id: scope.threadId, runId: null }]);
        const threadRecord = yield* evidence.readRecord({
          kind: "thread",
          id: scope.threadId,
          revision: threadPage.revision,
          offset: 0,
          limit: 8_192,
        });
        const canonicalThread = yield* decodeThread(threadRecord.json);
        expect(canonicalThread.linkedPullRequest).toEqual(thread().linkedPullRequest);
        expect(canonicalThread.lineage).toEqual(thread().lineage);
        const withheld = host.bind({
          scope,
          version: "3",
          isCurrent: Effect.succeed(true),
          workspaceAccess: () =>
            Effect.fail(new FeatureProjectRepositoryError({ reason: "unavailable" })),
        });
        let checks = 0;
        const changed = host.bind({
          scope,
          version: "3",
          isCurrent: Effect.succeed(true),
          workspaceAccess: () =>
            Effect.succeed({
              checkout: undefined,
              verify: Effect.suspend(() => {
                checks++;
                return Effect.fail(new FeatureProjectRepositoryError({ reason: "unavailable" }));
              }),
            }),
        });
        expect((yield* Effect.flip(changed.readWorkspace)).reason).toBe("unavailable");
        expect((yield* Effect.flip(changed.query({ kind: "thread", limit: 1 }))).reason).toBe(
          "unavailable",
        );
        expect(
          (yield* Effect.flip(
            changed.readRecord({
              kind: "thread",
              id: scope.threadId,
              revision: threadPage.revision,
              offset: 0,
              limit: 8192,
            }),
          )).reason,
        ).toBe("unavailable");
        expect(checks).toBe(3);
        const history = yield* withheld.query({ kind: "message", limit: 1 });
        expect(history.items).toHaveLength(1);
        expect(yield* Effect.isFailure(withheld.readWorkspace)).toBe(true);
        expect(yield* Effect.isFailure(withheld.query({ kind: "thread", limit: 1 }))).toBe(true);
        expect(
          yield* Effect.isFailure(
            withheld.readRecord({
              kind: "thread",
              id: scope.threadId,
              revision: history.revision,
              offset: 0,
              limit: 8192,
            }),
          ),
        ).toBe(true);
        expect(
          (yield* host
            .bind({ scope, version: "1", isCurrent: Effect.succeed(true) })
            .query({ kind: "thread", limit: 1 })
            .pipe(Effect.flip)).reason,
        ).toBe("undeclared");
        expect(
          (yield* evidence.query({ kind: "thread", runId, limit: 1 }).pipe(Effect.flip)).reason,
        ).toBe("invalid-input");
        const first = yield* evidence.query({ kind: "message", runId, limit: 1 });
        expect(first.items.map((item) => item.id)).toEqual(["message:a"]);
        expect(first.completeness).toBe("more");
        const second = yield* evidence.query({
          kind: "message",
          runId,
          limit: 1,
          cursor: first.nextCursor!,
        });
        expect(second.items.map((item) => item.id)).toEqual([large.id]);
        expect(second.completeness).toBe("complete");
        expect(second.nextCursor).toBeNull();
        expect((yield* evidence.query({ kind: "run", runId, limit: 1 })).items[0]?.id).toBe(runId);
        expect((yield* evidence.query({ kind: "turn-item", runId, limit: 1 })).items[0]?.id).toBe(
          "answer",
        );

        let offset: number | null = 0;
        let json = "";
        let chunks = 0;
        while (offset !== null) {
          const chunk: FeatureEvidenceRecord = yield* evidence.readRecord({
            kind: "message",
            id: large.id,
            revision: first.revision,
            offset,
            limit: 8_192,
          });
          expect(new TextEncoder().encode(chunk.json).byteLength).toBeLessThanOrEqual(32_768);
          expect(chunk.completeness).toBe(chunk.nextOffset === null ? "complete" : "more");
          json += chunk.json;
          offset = chunk.nextOffset;
          chunks += 1;
        }
        expect(chunks).toBeGreaterThan(1);
        const decoded = yield* decodeMessage(json);
        expect(decoded.text).toBe(large.text);
        const foreign = yield* Effect.result(
          evidence.readRecord({
            kind: "message",
            id: "message:foreign",
            revision: first.revision,
            offset: 0,
            limit: 1,
          }),
        );
        expect(Result.isFailure(foreign) && foreign.failure.reason).toBe("not-found");
        const escaped = yield* Effect.result(
          host
            .bind({
              scope: { ...scope, threadId: foreignThreadId },
              isCurrent: Effect.succeed(true),
            })
            .query({ kind: "message", runId, limit: 1, cursor: first.nextCursor! }),
        );
        expect(Result.isFailure(escaped) && escaped.failure.reason).toBe("invalid-input");
        for (const invalidScope of [
          { ...scope, projectId: ProjectId.make("other-project") },
          { ...scope, environmentId: EnvironmentId.make("other-environment") },
        ]) {
          const refused = yield* Effect.result(
            host.bind({ scope: invalidScope, isCurrent: Effect.succeed(true) }).readWorkspace,
          );
          expect(Result.isFailure(refused) && refused.failure.reason).toBe("invalid-scope");
        }
        yield* commit([
          {
            id: EventId.make("edit-message"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: { ...large, text: "edited" },
          },
        ]);
        const stalePage = yield* Effect.result(
          evidence.query({ kind: "message", runId, limit: 1, cursor: first.nextCursor! }),
        );
        const staleRecord = yield* Effect.result(
          evidence.readRecord({
            kind: "message",
            id: large.id,
            revision: first.revision,
            offset: 0,
            limit: 1,
          }),
        );
        expect(Result.isFailure(stalePage) && stalePage.failure.reason).toBe("stale");
        expect(Result.isFailure(staleRecord) && staleRecord.failure.reason).toBe("stale");
        const beforeLink = yield* evidence.readWorkspace;
        const link = {
          host: "github.com",
          repository: "example/repo",
          number: 7,
          url: "https://github.com/example/repo/pull/7",
          source: "manual" as const,
          linkedAt: DateTime.formatIso(now),
          snapshot: null,
          stack: null,
        };
        yield* commit([
          {
            id: EventId.make("link-pr"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.pull-request-link-updated",
            payload: link,
          },
        ]);
        expect(
          (yield* evidence
            .readRecord({
              kind: "thread",
              id: scope.threadId,
              revision: beforeLink.revision,
              offset: 0,
              limit: 8_192,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("stale");
        const linkedPage = yield* evidence.query({ kind: "thread", limit: 1 });
        const linkedRecord = yield* evidence.readRecord({
          kind: "thread",
          id: scope.threadId,
          revision: linkedPage.revision,
          offset: 0,
          limit: 8_192,
        });
        const linkedThread = yield* decodeThread(linkedRecord.json);
        expect(linkedThread.pullRequests).toContainEqual(link);
        current = false;
        const closed = yield* Effect.result(evidence.readWorkspace);
        expect(Result.isFailure(closed) && closed.failure.reason).toBe("stale");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("reads a batch once per id, within one size limit, under the readRecord rules", () =>
    Effect.gen(function* () {
      yield* seed;
      const foreign = ThreadId.make("foreign-thread");
      const itemId = TurnItemId.make("finished-tool");
      const update = (payload: OrchestrationV2ConversationMessage) => ({
        id: EventId.make(`updated:${payload.id}`),
        threadId: payload.threadId,
        occurredAt: now,
        type: "message.updated" as const,
        payload,
      });
      const half = "x".repeat(600_000);
      yield* commit([
        {
          id: EventId.make("foreign-created"),
          threadId: foreign,
          occurredAt: now,
          type: "thread.created",
          payload: thread(foreign),
        },
        update(message("message:first", half)),
        update(message("message:second", half)),
        update(message("message:small", "small")),
        update(message("message:huge", half + half)),
        update(message("message:foreign", "private", foreign)),
        event("tool", {
          type: "turn-item.updated",
          payload: {
            id: itemId,
            threadId: scope.threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: "echo fixture",
            output: "output",
            exitCode: 0,
          },
        }),
      ]);
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const bind = (version: "1" | "2" | "3", workspaceAccess?: WorkspaceAccess) => {
        const { readRecords, ...evidence } = host.bind({
          scope,
          version,
          isCurrent: Effect.succeed(true),
          ...(workspaceAccess && { workspaceAccess }),
        });
        return { ...evidence, readRecords: readRecords! };
      };
      const evidence = bind("3");
      const { revision } = yield* evidence.readWorkspace;
      const query = { kind: "message", revision } as const;

      const mixed = yield* evidence.readRecords({
        ...query,
        ids: [
          "message:huge",
          "message:foreign",
          "message:small",
          "message:first",
          "message:small",
          "message:absent",
          "message:second",
        ],
      });
      expect(mixed.revision).toBe(revision);
      expect(mixed.records.map(({ id }) => id)).toEqual(["message:small", "message:first"]);
      expect(mixed.omitted).toEqual([
        { id: "message:huge", reason: "too-large" },
        { id: "message:foreign", reason: "not-found" },
        { id: "message:absent", reason: "not-found" },
        { id: "message:second", reason: "budget" },
      ]);
      const single = yield* evidence.readRecord({
        ...query,
        id: "message:small",
        offset: 0,
        limit: 8_192,
      });
      expect(mixed.records[0]).toEqual({
        id: "message:small",
        json: single.json,
        characters: single.characters,
      });
      const next = yield* evidence.readRecords({ ...query, ids: ["message:second"] });
      expect(next.records.map(({ id }) => id)).toEqual(["message:second"]);
      expect(next.omitted).toEqual([]);

      const tools = yield* evidence.query({
        kind: "turn-item",
        turnItemFilter: "finished-tools",
        limit: 1,
      });
      expect(
        (yield* evidence.readRecords({ kind: "turn-item", ids: [itemId], revision })).records[0]
          ?.recordRevision,
      ).toBe(tools.items[0]?.recordRevision);

      const reason = <A>(read: Effect.Effect<A, FeatureEvidenceError>) =>
        Effect.map(Effect.flip(read), (error) => error.reason);
      for (const ids of [[], Array.from({ length: 101 }, (_, index) => `message:${index}`)])
        expect(yield* reason(evidence.readRecords({ ...query, ids }))).toBe("invalid-input");
      const live = { kind: "thread", ids: [scope.threadId], revision } as const;
      expect(yield* reason(bind("1").readRecords(live))).toBe("undeclared");
      expect(
        yield* reason(bind("2").readRecords({ kind: "node", ids: ["node:any"], revision })),
      ).toBe("undeclared");

      const unavailable = new FeatureProjectRepositoryError({ reason: "unavailable" });
      const refused = bind("3", () => Effect.fail(unavailable));
      expect(
        (yield* refused.readRecords({ ...query, ids: ["message:small"] })).records,
      ).toHaveLength(1);
      expect(yield* reason(refused.readRecords(live))).toBe("unavailable");
      const moved = { ...thread(), worktreePath: "/workspace/worktree", archivedAt: now };
      const services = yield* Effect.context<
        | SqlClient.SqlClient
        | OrchestrationEventStore.OrchestrationEventStore
        | ProjectionStore.ProjectionStoreV2
      >();
      const changing = bind("3", () =>
        Effect.succeed({
          checkout: undefined,
          verify: commit([
            event("moved", { type: "thread.metadata-updated", payload: moved }),
          ]).pipe(Effect.provideContext(services), Effect.orDie),
        }),
      );
      expect(yield* reason(changing.readRecords(live))).toBe("unavailable");

      const small = { kind: "message", ids: ["message:small"] } as const;
      expect(yield* reason(evidence.readRecords({ ...small, revision }))).toBe("stale");
      const archived = yield* evidence.readWorkspace;
      expect(archived.threadArchived).toBe(true);
      expect(
        (yield* evidence.readRecords({ ...small, revision: archived.revision })).records,
      ).toHaveLength(1);
      yield* commit([
        event("deleted", { type: "thread.deleted", payload: { ...moved, deletedAt: now } }),
      ]);
      const deleted = yield* evidence.readWorkspace;
      expect(yield* reason(evidence.readRecords({ ...small, revision: deleted.revision }))).toBe(
        "invalid-scope",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "replays scoped lifecycle metadata through a fixed watermark and requires resync after pruning",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const evidence = host.bind({ scope, isCurrent: Effect.succeed(true) });
        const baseline = yield* evidence.readWorkspace;
        const first = yield* evidence.readChanges({ afterSequence: 0, limit: 1 });
        expect(first.completeness).toBe("more");
        expect(first.items[0]?.subject).toBe("project");
        const moved = { ...thread(), worktreePath: "/workspace/worktree", branch: "feature" };
        yield* commit([
          {
            id: EventId.make("workspace-moved"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.metadata-updated",
            payload: moved,
          },
        ]);
        const pinned = yield* evidence.readChanges({
          afterSequence: first.nextSequence,
          throughSequence: first.throughSequence,
          limit: 100,
        });
        expect(pinned.completeness).toBe("complete");
        expect(pinned.items.map((item) => item.eventType)).toEqual(["thread.created"]);
        const workspace = yield* evidence.readWorkspace;
        expect(workspace.cwd).toBe("/workspace/worktree");
        expect(workspace.revision).not.toBe(baseline.revision);
        const caughtUp = yield* evidence.readChanges({
          afterSequence: pinned.nextSequence,
          limit: 100,
        });
        expect(caughtUp.items.map((item) => item.eventType)).toEqual(["thread.metadata-updated"]);
        yield* commit([
          {
            id: EventId.make("thread-deleted"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.deleted",
            payload: { ...moved, deletedAt: now },
          },
        ]);
        const tombstone = yield* evidence.readWorkspace;
        expect(tombstone.threadDeleted).toBe(true);
        const deletion = yield* evidence.readChanges({
          afterSequence: caughtUp.nextSequence,
          limit: 100,
        });
        expect(deletion.items.map((item) => item.eventType)).toEqual(["thread.deleted"]);
        const refused = yield* Effect.result(evidence.query({ kind: "message", limit: 1 }));
        expect(Result.isFailure(refused) && refused.failure.reason).toBe("invalid-scope");
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM orchestration_events WHERE sequence <= ${deletion.throughSequence}`;
            yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_metadata(projection_name, schema_version, last_sequence, updated_at)
          VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${deletion.throughSequence}, ${DateTime.formatIso(now)})`;
          }),
        );
        const expired = yield* evidence.readChanges({
          afterSequence: baseline.watermark,
          limit: 100,
        });
        expect(expired.completeness).toBe("resync-required");
        expect(expired.items).toEqual([]);
        expect(expired.nextSequence).toBe(baseline.watermark);
        expect((yield* evidence.readWorkspace).revision).toBe(tombstone.revision);
        const current = yield* evidence.readChanges({
          afterSequence: deletion.throughSequence,
          limit: 100,
        });
        expect(current.completeness).toBe("complete");
        expect(current.items).toEqual([]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "invalidates execution pages when another stream updates or transfers an owned provider thread",
    () =>
      Effect.gen(function* () {
        yield* seed;
        yield* createSourceThread;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
        const source = host.bind({
          scope: { ...scope, threadId: sourceThreadId },
          version: "3",
          isCurrent: Effect.succeed(true),
        });
        const query = { kind: "provider-thread", limit: 1, activeOnly: true } as const;
        const first = provider("provider:a");
        const second = provider("provider:b");
        yield* storeProvider(first, scope.threadId, [scope.threadId]);
        yield* storeProvider(second, scope.threadId, [scope.threadId]);
        const page = yield* evidence.query(query);
        expect(page.items.map(({ id }) => id)).toEqual([first.id]);
        const resume = { ...query, cursor: page.nextCursor! };
        yield* commit([
          {
            id: EventId.make("unrelated"),
            threadId: sourceThreadId,
            occurredAt: now,
            type: "message.updated",
            payload: message("other-message", "Unrelated", sourceThreadId),
          },
        ]);
        expect((yield* evidence.query(resume)).items.map(({ id }) => id)).toEqual([second.id]);
        const updated = {
          ...second,
          nativeThreadRef: {
            driver: second.driver,
            nativeId: "new-native-id",
            strength: "strong" as const,
          },
          updatedAt: DateTime.add(now, { seconds: 1 }),
        };
        yield* storeProvider(updated, scope.threadId, [scope.threadId]);
        expect((yield* evidence.query(resume).pipe(Effect.flip)).reason).toBe("stale");
        const refreshed = yield* evidence.query(query);
        const recordQuery = {
          kind: "provider-thread",
          id: second.id,
          revision: refreshed.revision,
          offset: 0,
          limit: 8_192,
        } as const;
        const record = yield* evidence.readRecord(recordQuery);
        expect(JSON.parse(record.json)).toMatchObject({
          id: second.id,
          nativeThreadRef: updated.nativeThreadRef,
        });
        expect(
          (yield* evidence.query({ ...query, cursor: refreshed.nextCursor! })).items.map(
            ({ id }) => id,
          ),
        ).toEqual([second.id]);
        const observed: FeatureEvidenceHost.EvidenceChangeSource[] = [];
        const changes = yield* evidence
          .readChanges({ afterSequence: page.watermark, limit: 100 })
          .pipe(
            Effect.provideService(FeatureEvidenceHost.EvidenceChangeObservation, {
              record: (item) => observed.push(item),
            }),
          );
        expect(changes.items.map(({ eventType }) => eventType)).toEqual([
          "execution-evidence.invalidated",
        ]);
        expect(observed).toEqual([{ scope, revision: refreshed.revision }]);

        yield* storeProvider(
          { ...updated, updatedAt: DateTime.add(now, { seconds: 2 }) },
          sourceThreadId,
          [scope.threadId, sourceThreadId],
        );
        expect((yield* evidence.readRecord(recordQuery).pipe(Effect.flip)).reason).toBe("stale");
        const moved = yield* evidence.query({ ...query, limit: 10 });
        expect(moved.items.map(({ id }) => id)).toEqual([first.id]);
        expect(
          (yield* evidence
            .readRecord({ ...recordQuery, revision: moved.revision })
            .pipe(Effect.flip)).reason,
        ).toBe("not-found");
        const received = yield* source.query(query);
        expect(received.items.map(({ id }) => id)).toEqual([second.id]);
        yield* storeProvider(
          { ...updated, updatedAt: DateTime.add(now, { seconds: 3 }) },
          scope.threadId,
          [scope.threadId, sourceThreadId],
        );
        const returned = yield* evidence.query({ ...query, limit: 10 });
        expect(returned.revision).not.toBe(refreshed.revision);
        expect(returned.items.map(({ id }) => id)).toEqual([first.id, second.id]);
        expect((yield* source.query(query)).items).toEqual([]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "fences metadata, pruning, and execution coverage even when a cursor points at an existing row",
    () =>
      Effect.gen(function* () {
        yield* seed;
        yield* createSourceThread;
        yield* commit(
          ["first", "second"].map((id) => ({
            id: EventId.make(id),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: message(id, id),
          })),
        );
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const binding = { scope, isCurrent: Effect.succeed(true) };
        const evidence = host.bind({ ...binding, version: "2" });
        const query = { kind: "message", limit: 1 } as const;
        const first = yield* evidence.query(query);
        const resume = { ...query, cursor: first.nextCursor! };
        const sql = yield* SqlClient.SqlClient;
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const updates = yield* events.appendAgentEvents({
              events: [
                {
                  id: EventId.make("owner-metadata"),
                  threadId: sourceThreadId,
                  occurredAt: now,
                  type: "thread.metadata-updated",
                  payload: thread(scope.threadId),
                },
              ],
            });
            const sequence = updates[0]!.sequence;
            yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence, metadata_sequence)
          VALUES (${scope.threadId}, ${sequence}, ${sequence})`;
          }),
        );
        expect((yield* evidence.query(resume).pipe(Effect.flip)).reason).toBe("stale");
        const fresh = yield* evidence.query(query);
        expect(
          (yield* evidence.query({ ...query, cursor: fresh.nextCursor! })).items.map(
            ({ id }) => id,
          ),
        ).toEqual(["second"]);
        yield* setCoverageFloor(OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH, first.watermark);
        expect((yield* evidence.readWorkspace).revision).toBe(fresh.revision);
        expect(
          (yield* evidence.query({ ...query, cursor: fresh.nextCursor! }).pipe(Effect.flip)).reason,
        ).toBe("stale");
        const execution = host.bind({ ...binding, version: "3" });
        const priorCoverage = yield* execution.query(query);
        yield* setCoverageFloor("execution-evidence-covered-after", first.watermark);
        expect((yield* execution.readWorkspace).revision).toBe(priorCoverage.revision);
        expect(
          (yield* execution
            .query({ ...query, cursor: priorCoverage.nextCursor! })
            .pipe(Effect.flip)).reason,
        ).toBe("stale");
        expect(
          (yield* execution.readChanges({ afterSequence: first.watermark - 1, limit: 1 }))
            .completeness,
        ).toBe("resync-required");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("binds project change cursors to the worker, project, and thread membership", () =>
    Effect.gen(function* () {
      yield* seed;
      const otherProject = ProjectId.make("other-project");
      yield* createProject(otherProject);
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const binding = {
        projectId: scope.projectId,
        workerId: "worker",
        version: "2",
        isCurrent: Effect.succeed(true),
      } as const;
      const worker = host.bindProject(binding);
      const baseline = yield* worker.readChanges({ limit: 10 });
      expect(baseline.completeness).toBe("resync-required");
      const evidence = yield* worker.thread(scope.threadId);
      yield* commit([
        {
          id: EventId.make("move-thread"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "thread.metadata-updated",
          payload: { ...thread(), projectId: otherProject },
        },
      ]);
      yield* worker.awaitChange(baseline.cursor);
      const changes = yield* worker.readChanges({ cursor: baseline.cursor, limit: 10 });
      expect(changes.items).toMatchObject([{ threadId: scope.threadId, membership: "removed" }]);
      expect((yield* evidence.readWorkspace.pipe(Effect.flip)).reason).toBe("invalid-scope");
      for (const otherBinding of [
        { ...binding, projectId: otherProject },
        { ...binding, workerId: "different-worker" },
      ]) {
        const foreign = host.bindProject(otherBinding);
        expect(
          (yield* foreign.readChanges({ cursor: baseline.cursor, limit: 10 }).pipe(Effect.flip))
            .reason,
        ).toBe("invalid-input");
      }
      // Pruning up to a caught-up cursor hides no events but still makes the worker rebuild once.
      yield* setCoverageFloor(OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH, changes.watermark);
      expect((yield* worker.awaitChange(changes.cursor).pipe(Effect.flip)).reason).toBe("stale");
      const pruned = yield* worker.readChanges({ cursor: changes.cursor, limit: 10 });
      expect(pruned.completeness).toBe("resync-required");
      expect((yield* worker.readChanges({ cursor: pruned.cursor, limit: 10 })).completeness).toBe(
        "complete",
      );
    }).pipe(Effect.provide(layer)),
  );
});
