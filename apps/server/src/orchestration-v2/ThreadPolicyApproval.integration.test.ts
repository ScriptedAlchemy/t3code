import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ChatAttachmentId,
  CommandId,
  ContextTransferId,
  EventId,
  NodeId,
  ProjectId,
  ThreadId,
  ThreadPolicyOperationError,
  type ChatAttachment,
  type ThreadPolicyApproval,
  type ThreadPolicyApprovalRespondRequest,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as DomainStore from "../plugins/DomainStore.ts";
import { StoredApproval } from "../plugins/ThreadPolicyApprovalStore.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PolicyApproval from "./PolicyApproval.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import {
  buildBoundedThreadProjection,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "./threadHistoryPaging.ts";
import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import {
  activate,
  create,
  createProject,
  decodeState,
  identity,
  layerRuntime,
  plan,
  providerInstanceId,
  awaitProviderTurn,
  awaitRunStatus,
  send,
  settleRun,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";

const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const principal = "approval-integration-session";
const sourceText = "Private source content awaiting review.";
const decodeStored = Schema.decodeSync(Schema.fromJsonString(StoredApproval));
const encodePayload = Schema.encodeSync(Schema.fromJsonString(PolicyApproval.ApprovalPayload));
const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));
const isThreadPolicyOperationError = Schema.is(ThreadPolicyOperationError);

const layerAttachmentCleanup = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-approval-cleanup-",
}).pipe(Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))));

const response = (
  approval: ThreadPolicyApproval,
  decision: ThreadPolicyApprovalRespondRequest["decision"] = "approve",
  commandId = CommandId.make(`${approval.scope.threadId}:respond`),
): ThreadPolicyApprovalRespondRequest => ({
  scope: approval.scope,
  proposalId: approval.id,
  commandId,
  digest: approval.digest,
  decision,
});

const stage = Effect.fn("ThreadPolicyApproval.integration.stage")(function* (
  id: string,
  uploadedSource?: {
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly sourceFingerprint: string;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  let decisions = 0;
  const registration = yield* activate(
    (input) => {
      decisions += 1;
      return {
        type: "needs-approval",
        summary: "Create the requested review task.",
        plan: plan(decodeState(input.snapshot.state).count + 1, [
          {
            type: "related-work.create",
            key: "review",
            initialExecutionKey: "initial",
            task: "Review the captured source request.",
          },
        ]),
      };
    },
    undefined,
    13,
  );
  yield* createProject();
  const { initialMessage: _initialMessage, ...parent } = create(id);
  yield* orchestrator.dispatch(parent);
  const source = {
    ...send(parent.threadId, `${id}:source`, sourceText),
    ...(uploadedSource === undefined ? {} : { attachments: uploadedSource.attachments }),
  };
  const dispatched = yield* orchestrator
    .dispatch(source)
    .pipe(
      Effect.provideService(PolicyApproval.RequestPrincipal, principal),
      Effect.provideService(PolicyApproval.SourceFingerprint, uploadedSource?.sourceFingerprint),
    );
  const scope = identity(parent.threadId).scope;
  const approvals = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
  const approval = approvals[0];
  if (approval === undefined) return yield* Effect.die("The routing proposal was not persisted.");
  assert.strictEqual(approval.sourceCommandId, source.commandId);
  assert.strictEqual(approval.status, "pending");
  return { source, approval, scope, dispatched, registration, decisions: () => decisions };
});

const assertNoSourceWork = Effect.fn("ThreadPolicyApproval.integration.assertNoSourceWork")(
  function* (staged: Effect.Success<ReturnType<typeof stage>>) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const parent = yield* orchestrator.getThreadProjection(staged.scope.threadId);
    assert.isEmpty(parent.messages);
    assert.isEmpty(parent.runs);
    assert.isEmpty(parent.subagents);
    assert.isNull(yield* domains.inspect(identity(staged.scope.threadId)));
  },
);

const awaitTaskCompletion = Effect.fn("ThreadPolicyApproval.integration.awaitTaskCompletion")(
  function* (parentId: ThreadId, taskId: NodeId) {
    const sink = yield* EventSink.EventSinkV2;
    const completion = yield* sink
      .stream({ threadId: parentId, afterSequence: 0, eventType: "subagent.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.id === taskId &&
            event.payload.status === "completed",
        ),
        Stream.runHead,
      );
    assert.isTrue(Option.isSome(completion));
  },
);

it.effect.each(["raw", "captured"] as const)(
  "fences racing source receipts by scope and exact %s source identity",
  (fingerprintMode) =>
    Effect.gen(function* () {
      const prepared = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const resume = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const ids = [
        `approval-source-race-${fingerprintMode}-a`,
        `approval-source-race-${fingerprintMode}-b`,
      ];
      const captured = new Map<
        ThreadId,
        Parameters<EventSink.EventSinkV2Shape["commitCommand"]>[0]
      >();
      let pause = true;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const commit = sink.commitCommand;
        const spy = vi.spyOn(sink, "commitCommand").mockImplementation((input) => {
          if (!pause || input.approvalProposal === undefined) return commit(input);
          captured.set(input.threadId, input);
          const index = ids.indexOf(input.threadId);
          return Deferred.succeed(prepared[index]!, undefined).pipe(
            Effect.andThen(Deferred.await(resume[index]!)),
            Effect.andThen(commit(input)),
          );
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
        let decisions = 0;
        yield* activate(
          () => {
            decisions += 1;
            return { type: "needs-approval", summary: "Review this source.", plan: plan(1, []) };
          },
          undefined,
          13,
        );
        yield* createProject();
        for (const id of ids) {
          const { initialMessage: _initialMessage, ...thread } = create(id);
          yield* orchestrator.dispatch(thread);
        }
        const sources = ids.map((id) =>
          send(ThreadId.make(id), `approval-source-race-${fingerprintMode}:shared`, sourceText),
        );
        const fibers = yield* Effect.forEach(sources, (source) =>
          orchestrator
            .dispatch(source)
            .pipe(
              Effect.provideService(PolicyApproval.RequestPrincipal, principal),
              Effect.provideService(
                PolicyApproval.SourceFingerprint,
                fingerprintMode === "raw" ? PolicyApproval.sourceFingerprint(source) : undefined,
              ),
              Effect.result,
              Effect.forkScoped,
            ),
        );
        for (const ready of prepared) yield* Deferred.await(ready);
        yield* Deferred.succeed(resume[0]!, undefined);
        const accepted = yield* Fiber.join(fibers[0]!);
        assert.isTrue(Result.isSuccess(accepted));
        yield* Deferred.succeed(resume[1]!, undefined);
        const refused = yield* Fiber.join(fibers[1]!);
        assert.isTrue(Result.isFailure(refused));
        if (Result.isFailure(refused)) {
          assert.strictEqual(refused.failure._tag, "ThreadPolicyOperationError");
          if (refused.failure._tag === "ThreadPolicyOperationError")
            assert.strictEqual(refused.failure.code, "command-conflict");
        }
        pause = false;
        const original = captured.get(ThreadId.make(ids[0]!))!;
        const proposal = original.approvalProposal!;
        const payload = PolicyApproval.readPayload(proposal.record);
        if (!("routing" in payload))
          return yield* Effect.die("Expected a captured routing proposal.");
        const capturedSource = payload.command;
        if (capturedSource.type !== "message.dispatch")
          return yield* Effect.die("Expected a captured message source.");
        const later = DateTime.add(original.acceptedAt, { minutes: 1 });
        const replacement = PolicyApproval.createProposal({
          scope: proposal.record.scope,
          command:
            fingerprintMode === "raw"
              ? {
                  ...capturedSource,
                  attachments: [
                    {
                      type: "image",
                      id: ChatAttachmentId.make("replacement-00000000-0000-4000-8000-000000000001"),
                      name: "reclaimed.png",
                      mimeType: "image/png",
                      sizeBytes: 3,
                    },
                  ],
                }
              : capturedSource,
          routing: payload.routing,
          witness: payload.witness,
          summary: proposal.record.summary,
          principal,
          ...(payload.sourceFingerprint === undefined
            ? {}
            : { sourceFingerprint: payload.sourceFingerprint }),
          now: later,
        });
        assert.notStrictEqual(replacement.digest, proposal.record.digest);
        const replay = yield* sink.commitCommand({
          ...original,
          acceptedAt: later,
          approvalProposal: { ...proposal, record: replacement },
        });
        assert.isFalse(replay.committed);
        if (Result.isSuccess(accepted))
          assert.strictEqual(replay.receipt.resultSequence, accepted.success.sequence);
        for (const record of [
          { ...replacement, requestingPrincipal: "another-principal" },
          {
            ...replacement,
            scope: { ...replacement.scope, projectId: ProjectId.make("another-project") },
          },
          {
            ...replacement,
            payload: decodeJson(
              encodePayload({
                ...payload,
                ...(fingerprintMode === "raw"
                  ? { sourceFingerprint: "a-different-raw-source" }
                  : { command: { ...capturedSource, text: "A different captured source." } }),
              }),
            ),
          },
        ]) {
          const conflict = yield* sink
            .commitCommand({
              ...original,
              approvalProposal: { ...proposal, record },
            })
            .pipe(Effect.flip);
          assert.instanceOf(conflict.cause, ThreadPolicyOperationError);
          if (isThreadPolicyOperationError(conflict.cause))
            assert.strictEqual(conflict.cause.code, "command-conflict");
        }
        const winnerScope = identity(ThreadId.make(ids[0]!)).scope;
        const loserScope = identity(ThreadId.make(ids[1]!)).scope;
        const winnerApprovals = yield* orchestrator.listThreadPolicyApprovals(
          { scope: winnerScope },
          scopes,
        );
        assert.lengthOf(winnerApprovals, 1);
        assert.strictEqual(winnerApprovals[0]?.sourceCommandId, sources[0]!.commandId);
        assert.isEmpty(
          yield* orchestrator.listThreadPolicyApprovals({ scope: loserScope }, scopes),
        );
        const loser = yield* orchestrator.getThreadProjection(ThreadId.make(ids[1]!));
        assert.isEmpty(loser.turnItems);
        assert.isEmpty(loser.messages);
        assert.isEmpty(loser.runs);
        assert.strictEqual(decisions, 2);
      }).pipe(Effect.provide(layerRuntime(`approval-source-race-${fingerprintMode}`)));
    }).pipe(Effect.scoped),
);

it.effect(
  "deletes proposal-only upload files and sidecars while retaining files shown by a live fork",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const cleanupAttachments = ResourceCleanupService.makeCleanupAttachments(
        fs,
        config.attachmentsDir,
      );
      const sql = yield* SqlClient.SqlClient;
      const registration = yield* activate(
        (input) => ({
          type: "needs-approval",
          summary: "Review the uploaded files.",
          plan: plan(decodeState(input.snapshot.state).count + 1, []),
        }),
        undefined,
        13,
      );
      yield* createProject();
      const id = "approval-file-delete";
      const { initialMessage: _initialMessage, ...thread } = create(id);
      yield* orchestrator.dispatch(thread);
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [thread.projectId]: { providerInstances: { [providerInstanceId]: { enabled: true } } },
        },
      });
      const claimed: Array<ChatAttachment> = [];
      const paths: Array<string> = [];
      for (const [index, commandId] of [
        `${id}:approved-source`,
        `${id}:pending-source`,
      ].entries()) {
        const attachment: ChatAttachment = {
          type: "image",
          id: ChatAttachmentId.make(createPendingAttachmentId()),
          name: "review.png",
          mimeType: "image/png",
          sizeBytes: 3,
        };
        const pendingPath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment,
        })!;
        yield* fs.writeFile(pendingPath, new Uint8Array([1, 2, 3]));
        yield* fs.writeFileString(`${pendingPath}.txt`, "Retained extracted text.");
        const source = {
          ...send(thread.threadId, commandId, sourceText),
          attachments: [...claimed, attachment],
        };
        yield* ThreadMessageIntake.dispatchCommand(source, { managesProviders: true }).pipe(
          Effect.provideService(PolicyApproval.RequestPrincipal, principal),
        );
        const records = yield* sql<{ readonly record_json: string }>`
        SELECT record_json FROM plugin_thread_policy_approvals WHERE source_command_id = ${source.commandId}
      `;
        const record = decodeStored(records[0]!.record_json);
        const payload = PolicyApproval.readPayload(record);
        if (!("routing" in payload))
          return yield* Effect.die("Expected a captured routing proposal.");
        const capturedSource = payload.command;
        if (capturedSource.type !== "message.dispatch")
          return yield* Effect.die("Expected a captured message.");
        const owned = capturedSource.attachments.at(-1)!;
        claimed.push(owned);
        const path = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: owned,
        })!;
        paths.push(path);
        assert.isTrue(yield* fs.exists(path));
        assert.isTrue(yield* fs.exists(`${path}.txt`));
        if (index === 0) {
          yield* orchestrator.respondThreadPolicyApproval(response(record), scopes, principal);
          const parent = yield* orchestrator.getThreadProjection(thread.threadId);
          const run = parent.runs[0]!;
          yield* settleRun(thread.threadId, run.id);
          const forkId = ThreadId.make(`${id}:fork`);
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                type: "thread.created",
                id: EventId.make(`${id}:fork-created`),
                threadId: forkId,
                occurredAt: now,
                payload: {
                  ...parent.thread,
                  id: forkId,
                  lineage: {
                    parentThreadId: thread.threadId,
                    relationshipToParent: "fork",
                    rootThreadId: thread.threadId,
                  },
                  forkedFrom: { type: "run", threadId: thread.threadId, runId: run.id },
                },
              },
              {
                type: "context-transfer.created",
                id: EventId.make(`${id}:fork-transfer`),
                threadId: forkId,
                occurredAt: now,
                payload: {
                  id: ContextTransferId.make(`${id}:fork-transfer`),
                  type: "fork",
                  sourceThreadId: thread.threadId,
                  targetThreadId: forkId,
                  sourcePoint: { threadId: thread.threadId, runId: run.id },
                  basePoint: null,
                  sourceProviderInstanceId: providerInstanceId,
                  targetProviderInstanceId: providerInstanceId,
                  targetRunId: null,
                  status: "pending",
                  resolution: null,
                  createdBy: "user",
                  error: null,
                  createdAt: now,
                  updatedAt: now,
                  consumedAt: null,
                },
              },
            ],
          });
        }
      }
      yield* Scope.close(registration, Exit.void);
      const deletionId = CommandId.make(`${id}:delete`);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: deletionId,
        threadId: thread.threadId,
      });
      const attachmentIds = (yield* outbox.listByCommandId(deletionId)).flatMap((effect) =>
        effect.request.type === "attachment.cleanup" ? effect.request.attachmentIds : [],
      );
      assert.deepEqual(attachmentIds, [claimed[1]!.id]);
      assert.isEmpty(
        yield* sql`SELECT proposal_id FROM plugin_thread_policy_approvals WHERE thread_id = ${thread.threadId}`,
      );
      yield* cleanupAttachments(attachmentIds);
      assert.isFalse(yield* fs.exists(paths[1]!));
      assert.isFalse(yield* fs.exists(`${paths[1]}.txt`));
      assert.isTrue(yield* fs.exists(paths[0]!));
      assert.isTrue(yield* fs.exists(`${paths[0]}.txt`));
      const forkDeletionId = CommandId.make(`${id}:delete-fork`);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: forkDeletionId,
        threadId: ThreadId.make(`${id}:fork`),
      });
      const forkIds = (yield* outbox.listByCommandId(forkDeletionId)).flatMap((effect) =>
        effect.request.type === "attachment.cleanup" ? effect.request.attachmentIds : [],
      );
      assert.deepEqual(forkIds, [claimed[0]!.id]);
      yield* cleanupAttachments(forkIds);
      assert.isFalse(yield* fs.exists(paths[0]!));
      assert.isFalse(yield* fs.exists(`${paths[0]}.txt`));
    }).pipe(
      Effect.provide(Layer.merge(layerRuntime("approval-file-delete"), layerAttachmentCleanup)),
      Effect.scoped,
    ),
);

it.effect(
  "recovers an upload retry by its raw source fingerprint without replacing captured attachments",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const id = "approval-upload-replay";
      const pending: ChatAttachment = {
        type: "image",
        id: ChatAttachmentId.make("pending-00000000-0000-4000-8000-000000000001"),
        name: "review.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const original = {
        ...pending,
        id: ChatAttachmentId.make(`${id}-00000000-0000-4000-8000-000000000002`),
      };
      const reclaimed = {
        ...pending,
        id: ChatAttachmentId.make(`${id}-00000000-0000-4000-8000-000000000003`),
      };
      const rawSource = {
        ...send(ThreadId.make(id), `${id}:source`, sourceText),
        attachments: [pending],
      };
      const fingerprint = PolicyApproval.sourceFingerprint(rawSource);
      const staged = yield* stage(id, {
        attachments: [original],
        sourceFingerprint: fingerprint,
      });
      for (const attachments of [[reclaimed], [pending]]) {
        const replay = yield* orchestrator
          .dispatch({ ...staged.source, attachments })
          .pipe(
            Effect.provideService(PolicyApproval.RequestPrincipal, principal),
            Effect.provideService(PolicyApproval.SourceFingerprint, fingerprint),
          );
        assert.isTrue(replay.replayed);
        assert.strictEqual(replay.sequence, staged.dispatched.sequence);
      }
      for (const changed of [
        {
          principal,
          fingerprint: PolicyApproval.sourceFingerprint({
            ...rawSource,
            text: "A different raw request.",
          }),
        },
        { principal: "another-session", fingerprint },
      ]) {
        const refused = yield* orchestrator
          .dispatch({ ...staged.source, attachments: [reclaimed] })
          .pipe(
            Effect.provideService(PolicyApproval.RequestPrincipal, changed.principal),
            Effect.provideService(PolicyApproval.SourceFingerprint, changed.fingerprint),
            Effect.flip,
          );
        assert.strictEqual(refused._tag, "ThreadPolicyOperationError");
        if (refused._tag === "ThreadPolicyOperationError")
          assert.strictEqual(refused.code, "command-conflict");
      }
      assert.deepEqual(
        yield* orchestrator.listThreadPolicyApprovals({ scope: staged.scope }, scopes),
        [staged.approval],
      );
      assert.strictEqual(staged.decisions(), 1);
      yield* assertNoSourceWork(staged);
      const approved = yield* orchestrator.respondThreadPolicyApproval(
        response(staged.approval),
        scopes,
        principal,
      );
      assert.strictEqual(approved.approval.status, "approved");
      const parent = yield* orchestrator.getThreadProjection(staged.scope.threadId);
      assert.deepEqual(
        parent.messages.map(({ id, attachments }) => ({ id, attachments })),
        [{ id: staged.source.messageId, attachments: [original] }],
      );
    }).pipe(Effect.provide(layerRuntime("approval-upload-replay")), Effect.scoped),
);

it.effect(
  "commits the captured source, child, and response atomically and replays exact decisions",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const sql = yield* SqlClient.SqlClient;
      const staged = yield* stage("approval-atomic");
      yield* assertNoSourceWork(staged);
      assert.isFalse("payload" in staged.approval);
      assert.isFalse("requestingPrincipal" in staged.approval);
      const sourceReplay = yield* orchestrator
        .dispatch(staged.source)
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
      assert.isTrue(sourceReplay.replayed);
      assert.strictEqual(sourceReplay.sequence, staged.dispatched.sequence);
      const sourceConflict = yield* orchestrator
        .dispatch({
          ...staged.source,
          text: "A different source payload using the old command ID.",
        })
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal), Effect.result);
      assert.isTrue(Result.isFailure(sourceConflict));
      assert.strictEqual(staged.decisions(), 1);

      const request = response(staged.approval);
      const before = yield* orchestrator.getThreadProjection(staged.scope.threadId);
      yield* sql`CREATE TRIGGER refuse_approval_response BEFORE INSERT
      ON plugin_thread_policy_approval_receipts WHEN NEW.command_id = 'approval-atomic:respond'
      BEGIN SELECT RAISE(ABORT, 'fixture response receipt failure'); END`;
      const failed = yield* orchestrator
        .respondThreadPolicyApproval(request, scopes, principal)
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(failed));
      yield* assertNoSourceWork(staged);
      assert.deepEqual(yield* orchestrator.getThreadProjection(staged.scope.threadId), before);
      assert.deepEqual(
        yield* orchestrator.recoverThreadPolicyApproval(request, scopes, principal),
        {
          status: "missing",
          commandId: request.commandId,
        },
      );
      assert.strictEqual(
        (yield* orchestrator.listThreadPolicyApprovals({ scope: staged.scope }, scopes))[0]?.status,
        "pending",
      );
      yield* sql`DROP TRIGGER refuse_approval_response`;

      const accepted = yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal);
      assert.strictEqual(accepted.approval.status, "approved");
      assert.strictEqual(accepted.approval.resultSequence, accepted.sequence);
      const parent = yield* orchestrator.getThreadProjection(staged.scope.threadId);
      assert.strictEqual(parent.messages.length, 1);
      assert.strictEqual(parent.messages[0]?.id, staged.source.messageId);
      assert.strictEqual(parent.runs.length, 1);
      assert.strictEqual(parent.subagents.length, 1);
      const childId = parent.subagents[0]!.childThreadId;
      if (childId === null) return yield* Effect.die("The approved child was not persisted.");
      const child = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(child.runs.length, 1);
      assert.strictEqual(child.runs[0]?.policyWork?.origin, "create");
      assert.deepEqual((yield* domains.inspect(identity(staged.scope.threadId)))?.state, {
        count: 1,
      });
      const observations = yield* domains.readCommitted(identity(staged.scope.threadId));
      assert.strictEqual(observations.length, 1);
      assert.strictEqual(observations[0]?.commandId, staged.source.commandId);
      assert.strictEqual(observations[0]?.coreSequence, accepted.sequence);
      assert.strictEqual(staged.decisions(), 1);

      assert.deepEqual(
        yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal),
        accepted,
      );
      assert.deepEqual(
        yield* orchestrator.recoverThreadPolicyApproval(request, scopes, principal),
        {
          status: "committed",
          ...accepted,
        },
      );
      const conflict = yield* orchestrator
        .respondThreadPolicyApproval({ ...request, decision: "decline" }, scopes, principal)
        .pipe(Effect.flip);
      assert.strictEqual(conflict.code, "command-conflict");
      const principalConflict = yield* orchestrator
        .recoverThreadPolicyApproval(request, scopes, "another-session")
        .pipe(Effect.flip);
      assert.strictEqual(principalConflict.code, "command-conflict");
      const laterDecision = yield* orchestrator.respondThreadPolicyApproval(
        response(staged.approval, "decline", CommandId.make("approval-atomic:late-decline")),
        scopes,
        principal,
      );
      assert.deepEqual(laterDecision.approval, accepted.approval);
      assert.deepEqual(yield* orchestrator.getThreadProjection(staged.scope.threadId), parent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
      assert.deepEqual(yield* domains.readCommitted(identity(staged.scope.threadId)), observations);
      assert.strictEqual(staged.decisions(), 1);
    }).pipe(Effect.provide(layerRuntime("approval-atomic")), Effect.scoped),
);

it.effect(
  "places later routing policy approvals after prior run history and keeps status updates anchored",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* activate(
        (input) =>
          input.command.text === "seed"
            ? { type: "augment", plan: plan(decodeState(input.snapshot.state).count + 1, []) }
            : {
                type: "needs-approval",
                summary: "Review the later routing request.",
                plan: plan(decodeState(input.snapshot.state).count + 1, []),
              },
        undefined,
        13,
      );
      yield* createProject();
      const { initialMessage: _initialMessage, ...thread } = create("approval-later-routing");
      yield* orchestrator.dispatch(thread);
      yield* orchestrator.dispatch(send(thread.threadId, "approval-later-routing:seed", "seed"));
      const initial = yield* orchestrator.getThreadProjection(thread.threadId);
      yield* settleRun(thread.threadId, initial.runs[0]!.id);
      const getProjection = () => orchestrator.getThreadProjection(thread.threadId);
      const before = yield* getProjection();
      const history = before.visibleTurnItems.map(({ sourceItemId }) => sourceItemId);
      assert.isNotEmpty(history);

      yield* orchestrator.dispatch(
        send(thread.threadId, "approval-later-routing:proposal", "review"),
      );
      const scope = identity(thread.threadId).scope;
      const [approval] = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
      assert(approval !== undefined);
      const pending = yield* getProjection();
      const notice = pending.visibleTurnItems.at(-1)?.item;
      assert(notice?.type === "system_notice");
      assert.deepInclude(notice.policyApproval, { id: approval.id, status: "pending" });
      assert.deepEqual(
        pending.visibleTurnItems.map(({ sourceItemId }) => sourceItemId),
        [...history, notice.id],
      );
      assert.lengthOf(pending.runs, 1);

      yield* orchestrator.respondThreadPolicyApproval(
        response(approval, "decline"),
        scopes,
        principal,
      );
      yield* orchestrator.dispatch(send(thread.threadId, "approval-later-routing:next", "seed"));
      const next = yield* getProjection();
      yield* settleRun(thread.threadId, next.runs.at(-1)!.id);
      const settled = yield* getProjection();
      const settledHistory = settled.visibleTurnItems.map(({ sourceItemId }) => sourceItemId);

      yield* orchestrator.dispatch(
        send(thread.threadId, "approval-later-routing:cancelled-proposal", "review"),
      );
      const latest = yield* getProjection();
      const cancelNotice = latest.visibleTurnItems.at(-1)?.item;
      assert(cancelNotice?.type === "system_notice");
      assert.strictEqual(cancelNotice.policyApproval?.status, "pending");
      assert.deepEqual(
        latest.visibleTurnItems.map(({ sourceItemId }) => sourceItemId),
        [...settledHistory, cancelNotice.id],
      );
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("approval-later-routing:stop"),
        threadId: thread.threadId,
      });
      const stopped = yield* getProjection();
      const latestIds = latest.visibleTurnItems.map(({ sourceItemId }) => sourceItemId);
      assert.deepEqual(
        stopped.visibleTurnItems
          .map(({ sourceItemId }) => sourceItemId)
          .filter((id) => latestIds.includes(id)),
        latestIds,
      );
      assert.deepEqual(
        stopped.visibleTurnItems.flatMap(({ item }) =>
          item.type === "system_notice" && item.policyApproval
            ? [[item.id, item.policyApproval.status]]
            : [],
        ),
        [
          [notice.id, "declined"],
          [cancelNotice.id, "cancelled"],
        ],
      );
    }).pipe(Effect.provide(layerRuntime("approval-later-routing")), Effect.scoped),
);

it.effect("approves a captured review delegation after an earlier review child settles", () =>
  Effect.gen(function* () {
    const provider = yield* makeControlledProvider(providerInstanceId);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const review = (key: string, task: string) => ({
        type: "related-work.create" as const,
        key,
        initialExecutionKey: "initial",
        task,
      });
      yield* activate(
        (input) =>
          input.command.text === "create"
            ? {
                type: "augment",
                plan: plan(decodeState(input.snapshot.state).count + 1, [
                  review("review", "Review the first request."),
                ]),
              }
            : {
                type: "needs-approval",
                summary: "Create a second review child.",
                plan: plan(decodeState(input.snapshot.state).count + 1, [
                  review("second-review", "Review the second request."),
                ]),
              },
        undefined,
        13,
      );
      yield* createProject();
      const thread = create("approval-settled-sibling");
      yield* orchestrator.dispatch(thread);
      const first = yield* orchestrator.getThreadProjection(thread.threadId);
      const firstTask = first.subagents[0]!;
      assert.isDefined(firstTask.childThreadId);
      yield* worker.drain();
      yield* awaitProviderTurn(thread.threadId, firstTask.runId!);
      const firstChild = yield* orchestrator.getThreadProjection(firstTask.childThreadId!);
      const initial = firstChild.runs[0]!;
      // The parent's first turn ends; its review child keeps working.
      yield* provider.finish(firstTask.runId!, "completed");
      yield* awaitRunStatus(thread.threadId, firstTask.runId!, "completed", 0);
      yield* worker.drain();

      yield* orchestrator.dispatch(
        send(thread.threadId, "approval-settled-sibling:second", "second"),
      );
      yield* worker.drain();
      yield* awaitProviderTurn(thread.threadId, first.runs.at(-1)!.id);
      const scope = identity(thread.threadId).scope;
      const [approval] = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
      assert.isDefined(approval);
      assert.strictEqual(approval?.status, "pending");

      // The first review child settles while the second proposal waits for a person.
      yield* provider.finish(initial.id, "completed");
      yield* awaitRunStatus(firstTask.childThreadId!, initial.id, "completed", 0);
      yield* worker.drain();
      yield* awaitTaskCompletion(thread.threadId, firstTask.id);

      const result = yield* orchestrator.respondThreadPolicyApproval(
        response(approval!),
        scopes,
        principal,
      );
      assert.strictEqual(result.approval.status, "approved");
      const parent = yield* orchestrator.getThreadProjection(thread.threadId);
      assert.lengthOf(parent.subagents, 2);
    }).pipe(Effect.provide(layerRuntime("approval-settled-sibling", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "keeps a pending policy approval reachable after later turns push it out of the window",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* activate(
        (input) =>
          input.command.text === "seed"
            ? { type: "augment", plan: plan(decodeState(input.snapshot.state).count + 1, []) }
            : {
                type: "needs-approval",
                summary: "Review the captured request.",
                plan: plan(decodeState(input.snapshot.state).count + 1, []),
              },
        undefined,
        13,
      );
      yield* createProject();
      const { initialMessage: _initialMessage, ...thread } = create("approval-window");
      yield* orchestrator.dispatch(thread);
      yield* orchestrator.dispatch(send(thread.threadId, "approval-window:seed", "seed"));
      const initial = yield* orchestrator.getThreadProjection(thread.threadId);
      yield* settleRun(thread.threadId, initial.runs[0]!.id);
      yield* orchestrator.dispatch(send(thread.threadId, "approval-window:proposal", "review"));
      const scope = identity(thread.threadId).scope;
      const [approval] = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
      assert.isDefined(approval);
      const pending = yield* orchestrator.getThreadProjection(thread.threadId);
      const notice = pending.visibleTurnItems.at(-1)?.item;
      assert(notice?.type === "system_notice");
      assert.isDefined(notice.policyApproval);
      const proposalRunId = pending.runs.at(-1)!.id;
      const proposalTurn = pending.visibleTurnItems.filter(
        (row) => row.item.runId === proposalRunId,
      );
      assert.isNotEmpty(proposalTurn);

      yield* orchestrator.dispatch(send(thread.threadId, "approval-window:other", "review"));
      const proposals = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
      assert.lengthOf(proposals, 2);
      const { initialMessage: _foreignMessage, ...foreign } = create("approval-foreign");
      yield* orchestrator.dispatch(foreign);
      yield* orchestrator.dispatch(send(foreign.threadId, "approval-foreign:proposal", "review"));

      assert.lengthOf(
        yield* orchestrator.listThreadPolicyApprovals(
          { scope: identity(foreign.threadId).scope },
          scopes,
        ),
        1,
      );
      const inWindow = buildBoundedThreadProjection({
        projection: yield* orchestrator.getThreadProjection(thread.threadId),
        snapshotSequence: 1,
      });
      const localCards = inWindow.projection.visibleTurnItems.filter(
        ({ item }) => item.type === "system_notice" && item.policyApproval?.status === "pending",
      );
      assert.lengthOf(localCards, 2);
      assert.isFalse(localCards.some((row) => row.outsideHistoryWindow));
      // Later turns push the notice past the newest-turns window.
      for (let turn = 1; turn <= THREAD_HISTORY_PAGE_POLICY.maxUserTurns + 2; turn += 1) {
        yield* orchestrator.dispatch(
          send(thread.threadId, `approval-window:later-${turn}`, "seed"),
        );
        const current = yield* orchestrator.getThreadProjection(thread.threadId);
        yield* settleRun(thread.threadId, current.runs.at(-1)!.id);
      }
      const snapshot = yield* orchestrator.getThreadSnapshotWindow(thread.threadId, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        deferWork: "turn",
        detachPrompt: true,
        pruneOffWindowMessages: true,
      });
      const bounded = buildBoundedThreadProjection({
        projection: snapshot.projection,
        snapshotSequence: snapshot.snapshotSequence,
      });
      assert.isTrue(bounded.hasMoreHistory);
      // The proposal's own turn has scrolled away; only its pending card stays reachable.
      const boundedIds = bounded.projection.visibleTurnItems.map((row) => String(row.sourceItemId));
      for (const row of proposalTurn) assert.notInclude(boundedIds, String(row.sourceItemId));
      const retained = bounded.projection.visibleTurnItems.find(
        (row) => row.sourceItemId === notice.id,
      )?.item;
      assert(retained?.type === "system_notice");
      assert.deepInclude(retained.policyApproval, { id: approval!.id, status: "pending" });
      const tiny = buildBoundedThreadProjection({
        ...snapshot,
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxEncodedBytes: 1024 },
      });
      const cards = tiny.projection.visibleTurnItems.flatMap(({ item }) =>
        item.type === "system_notice" && item.policyApproval ? [item.policyApproval] : [],
      );
      assert.sameMembers(
        cards.map((card) => card.id),
        proposals.map((proposal) => proposal.id),
      );
      assert.lengthOf(cards, 2);
      assert.lengthOf(
        tiny.projection.visibleTurnItems.filter((row) => row.outsideHistoryWindow),
        2,
      );
      assert.lengthOf(
        bounded.projection.visibleTurnItems.filter((row) => row.outsideHistoryWindow),
        2,
      );
      const anchored = yield* orchestrator.getThreadSnapshotWindow(thread.threadId, {
        anchorItemId: snapshot.projection.visibleTurnItems.at(-1)!.sourceItemId,
        rowLimit: 2,
        userTurnLimit: 1,
      });
      assert.isFalse(
        anchored.projection.turnItems.some(
          (item) => item.type === "system_notice" && item.policyApproval !== undefined,
        ),
      );
      yield* orchestrator.respondThreadPolicyApproval(
        response(approval!, "decline"),
        scopes,
        principal,
      );
      const after = yield* orchestrator.getThreadSnapshotWindow(thread.threadId, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        deferWork: "turn",
      });
      const remaining = buildBoundedThreadProjection(after).projection.visibleTurnItems.flatMap(
        ({ item }) =>
          item.type === "system_notice" && item.policyApproval ? [item.policyApproval.id] : [],
      );
      assert.deepEqual(
        remaining,
        proposals.filter((proposal) => proposal.id !== approval!.id).map((proposal) => proposal.id),
      );
    }).pipe(Effect.provide(layerRuntime("approval-window")), Effect.scoped),
);

it.effect("allows a presentation-only title change before recompiling the captured plan", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const staged = yield* stage("approval-title");
    const before = yield* orchestrator.getThreadProjection(staged.scope.threadId);
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          type: "thread.metadata-updated",
          id: EventId.make("approval-title:presentation"),
          threadId: staged.scope.threadId,
          occurredAt: now,
          payload: { ...before.thread, title: "A new presentation title", updatedAt: now },
        },
      ],
    });
    const result = yield* orchestrator.respondThreadPolicyApproval(
      response(staged.approval),
      scopes,
      principal,
    );
    assert.strictEqual(result.approval.status, "approved");
    const parent = yield* orchestrator.getThreadProjection(staged.scope.threadId);
    assert.strictEqual(parent.thread.title, "A new presentation title");
    assert.strictEqual(parent.messages.length, 1);
    assert.strictEqual(parent.subagents.length, 1);
    assert.strictEqual(staged.decisions(), 1);
  }).pipe(Effect.provide(layerRuntime("approval-title")), Effect.scoped),
);

it.effect.each(["presentation-change", "semantic-change", "expiry", "stop"] as const)(
  "revalidates a prepared approval after a concurrent %s before the transaction commits",
  (change) =>
    Effect.gen(function* () {
      const prepared = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const commit = sink.commitCommand;
        const spy = vi
          .spyOn(sink, "commitCommand")
          .mockImplementation((input) =>
            input.approvalResolution?.status === "approved"
              ? Deferred.succeed(prepared, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.andThen(commit(input)),
                )
              : commit(input),
          );
        yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
        const staged = yield* stage(`approval-race-${change}`);
        const request = response(staged.approval);
        const deciding = yield* orchestrator
          .respondThreadPolicyApproval(request, scopes, principal)
          .pipe(Effect.forkScoped);
        yield* Deferred.await(prepared);
        if (change === "expiry") {
          yield* TestClock.adjust(24 * 60 * 60 * 1_000);
        } else if (change === "stop") {
          yield* sink.commitCommand({
            commandId: CommandId.make("approval-race:stop"),
            threadId: staged.scope.threadId,
            commandType: "thread.stop",
            acceptedAt: yield* DateTime.now,
            events: [],
            effects: [],
          });
        } else {
          const before = yield* orchestrator.getThreadProjection(staged.scope.threadId);
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                type: "thread.metadata-updated",
                id: EventId.make(`approval-race:${change}`),
                threadId: staged.scope.threadId,
                occurredAt: now,
                payload: {
                  ...before.thread,
                  ...(change === "presentation-change"
                    ? { title: "Renamed after approval preparation" }
                    : { branch: "changed-while-awaiting-commit" }),
                  updatedAt: now,
                },
              },
            ],
          });
        }
        yield* Deferred.succeed(resume, undefined);
        const result = yield* Fiber.join(deciding);
        assert.strictEqual(
          result.approval.status,
          change === "presentation-change"
            ? "approved"
            : change === "expiry"
              ? "expired"
              : change === "stop"
                ? "cancelled"
                : "stale",
        );
        if (change === "presentation-change") {
          const domains = yield* DomainStore.DomainStore;
          const parent = yield* orchestrator.getThreadProjection(staged.scope.threadId);
          assert.strictEqual(parent.thread.title, "Renamed after approval preparation");
          assert.strictEqual(parent.messages.length, 1);
          assert.strictEqual(parent.messages[0]?.id, staged.source.messageId);
          assert.strictEqual(parent.runs.length, 1);
          assert.strictEqual(parent.subagents.length, 1);
          assert.deepEqual((yield* domains.inspect(identity(staged.scope.threadId)))?.state, {
            count: 1,
          });
          const observations = yield* domains.readCommitted(identity(staged.scope.threadId));
          assert.strictEqual(observations.length, 1);
          assert.strictEqual(observations[0]?.commandId, staged.source.commandId);
          assert.strictEqual(observations[0]?.coreSequence, result.sequence);
        } else {
          yield* assertNoSourceWork(staged);
        }
        assert.strictEqual(staged.decisions(), 1);
        assert.deepEqual(
          yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal),
          result,
        );
      }).pipe(Effect.provide(layerRuntime(`approval-race-${change}`)));
    }).pipe(Effect.scoped),
);

it.effect.each(["decline", "expiry", "stop", "delete"] as const)(
  "resolves %s through host-owned state after the plugin is unloaded",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const staged = yield* stage(`approval-host-${action}`);
      const request = response(staged.approval, "decline");
      if (action === "delete") {
        yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal);
        yield* orchestrator
          .dispatch(
            send(staged.scope.threadId, "approval-host-delete:pending", "Another pending source"),
          )
          .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
      }
      yield* Scope.close(staged.registration, Exit.void);
      if (action === "delete") {
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("approval-host-delete:delete"),
          threadId: staged.scope.threadId,
        });
        assert.isEmpty(
          yield* sql`SELECT proposal_id FROM plugin_thread_policy_approvals WHERE thread_id = ${staged.scope.threadId}`,
        );
        assert.isEmpty(
          yield* sql`SELECT command_id FROM plugin_thread_policy_approval_receipts WHERE thread_id = ${staged.scope.threadId}`,
        );
        return;
      }
      if (action === "expiry") {
        yield* TestClock.adjust(24 * 60 * 60 * 1_000);
        const expired = yield* orchestrator.listThreadPolicyApprovals(
          { scope: staged.scope },
          scopes,
        );
        assert.strictEqual(expired[0]?.status, "expired");
      } else if (action === "stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("approval-host-stop:stop"),
          threadId: staged.scope.threadId,
        });
      }
      const result = yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal);
      assert.strictEqual(
        result.approval.status,
        action === "expiry" ? "expired" : action === "stop" ? "cancelled" : "declined",
      );
      yield* assertNoSourceWork(staged);
      assert.strictEqual(staged.decisions(), 1);
      assert.deepEqual(
        yield* orchestrator.recoverThreadPolicyApproval(request, scopes, principal),
        { status: "committed", ...result },
      );
    }).pipe(Effect.provide(layerRuntime(`approval-host-${action}`)), Effect.scoped),
);
