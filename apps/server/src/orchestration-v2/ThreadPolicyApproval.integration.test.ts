import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, rs } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import {
  ThreadPolicyOperationError,
  type ThreadPolicyApproval,
  type ThreadPolicyApprovalRespondRequest,
} from "@t3tools/contracts/threadPolicy";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as DomainStore from "../plugins/DomainStore.ts";
import * as ThreadPolicyApprovalStore from "../plugins/ThreadPolicyApprovalStore.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PolicyApproval from "./PolicyApproval.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import {
  activate,
  create,
  createProject,
  decodeState,
  identity,
  layerRuntime,
  plan,
  providerInstanceId,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";

const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const principal = "approval-integration-session";
const sourceText = "Private source content awaiting review.";
const encodePayload = Schema.encodeSync(Schema.fromJsonString(PolicyApproval.ApprovalPayload));
const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));
const isThreadPolicyOperationError = Schema.is(ThreadPolicyOperationError);

const layerAttachments = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-approval-uploads-",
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

const stage = Effect.fn("ThreadPolicyApproval.integration.stage")(function* (id: string) {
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
  const source = send(parent.threadId, `${id}:source`, sourceText);
  const dispatched = yield* orchestrator
    .dispatch(source)
    .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
  const scope = identity(parent.threadId).scope;
  const approvals = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
  const approval = approvals[0];
  if (approval === undefined) return yield* Effect.die("The routing proposal was not persisted.");
  assert.strictEqual(approval.sourceCommandId, source.commandId);
  assert.strictEqual(approval.status, "pending");
  return { source, approval, scope, dispatched, registration, decisions: () => decisions };
});

const settleRun = Effect.fn("ThreadPolicyChildWork.integration.settleRun")(function* (
  threadId: ThreadId,
  runId: RunId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const run = projection.runs.find((entry) => entry.id === runId)!;
  const now = yield* DateTime.now;
  const events: OrchestrationV2DomainEvent[] = [
    ...projection.turnItems
      .filter((item) => item.runId === run.id && item.type === "user_message")
      .map((item) => ({
        type: "turn-item.updated" as const,
        id: EventId.make(`child-work:read:${item.id}`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...item, status: "completed" as const, completedAt: now, updatedAt: now },
      })),
    ...projection.nodes
      .filter((node) => node.runId === run.id && node.kind !== "subagent")
      .map((node) => ({
        type: "node.updated" as const,
        id: EventId.make(`child-work:node:${node.id}`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...node, status: "completed" as const, completedAt: now },
      })),
    {
      type: "run.updated",
      id: EventId.make(`child-work:terminal:${run.id}`),
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: run.startedAt ?? now, completedAt: now },
    },
  ];
  yield* sink.writeWithEffects({
    commandId: CommandId.make(`child-work:terminal:${run.id}`),
    events,
    effects: [],
  });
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
        const spy = rs.spyOn(sink, "commitCommand").mockImplementation((input) => {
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
        if (!("routing" in payload)) return yield* Effect.die("Expected a routing proposal.");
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

const claimedFiles = Effect.fn("ThreadPolicyApproval.integration.claimedFiles")(function* (
  threadId: ThreadId,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readDirectory(config.attachmentsDir))
    .filter((name) => name.startsWith(`${threadId}-`))
    .toSorted();
});

const pendingUpload = Effect.fn("ThreadPolicyApproval.integration.pendingUpload")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const attachment: ChatAttachment = {
    type: "image",
    id: ChatAttachmentId.make(createPendingAttachmentId()),
    name: "review.png",
    mimeType: "image/png",
    sizeBytes: 3,
  };
  const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment })!;
  yield* fs.writeFile(path, new Uint8Array([1, 2, 3]));
  return { attachment, path };
});

const intake = (source: ReturnType<typeof send>, requester = principal) =>
  ThreadMessageIntake.dispatchCommand(source, { managesProviders: true }).pipe(
    Effect.provideService(PolicyApproval.RequestPrincipal, requester),
  );

const proposeEach = () =>
  activate(
    (input) => ({
      type: "needs-approval",
      summary: "Review the uploaded files.",
      plan: plan(decodeState(input.snapshot.state).count + 1, []),
    }),
    undefined,
    13,
  );

const capturedAttachments = Effect.fn("ThreadPolicyApproval.integration.capturedAttachments")(
  function* (commandId: CommandId) {
    const store = yield* ThreadPolicyApprovalStore.ThreadPolicyApprovalStore;
    const record = yield* store.getBySourceCommandId(commandId);
    if (record === null) return yield* Effect.die("The routing proposal was not persisted.");
    const payload = PolicyApproval.readPayload(record);
    if (!("routing" in payload) || payload.command.type !== "message.dispatch")
      return yield* Effect.die("Expected a captured message.");
    return { record, attachments: payload.command.attachments };
  },
);

it.effect("deletes an upload only a proposal holds and keeps one a live fork shows", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const registration = yield* proposeEach();
    yield* createProject();
    const id = "approval-file-delete";
    const { initialMessage: _initialMessage, ...thread } = create(id);
    yield* orchestrator.dispatch(thread);
    const claimed: Array<ChatAttachment> = [];
    for (const [index, commandId] of [`${id}:approved-source`, `${id}:pending-source`].entries()) {
      const { attachment } = yield* pendingUpload();
      const source = {
        ...send(thread.threadId, commandId, sourceText),
        attachments: [...claimed, attachment],
      };
      yield* intake(source);
      const { record, attachments } = yield* capturedAttachments(source.commandId);
      claimed.push(attachments.at(-1)!);
      assert.lengthOf(yield* claimedFiles(thread.threadId), claimed.length);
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
    const deleted = Effect.fn("ThreadPolicyApproval.integration.deleted")(function* (
      threadId: ThreadId,
    ) {
      const commandId = CommandId.make(`${threadId}:delete`);
      yield* orchestrator.dispatch({ type: "thread.delete", commandId, threadId });
      return (yield* outbox.listByCommandId(commandId)).flatMap((effect) =>
        effect.request.type === "attachment.cleanup" ? effect.request.attachmentIds : [],
      );
    });
    assert.deepEqual(yield* deleted(thread.threadId), [claimed[1]!.id]);
    assert.deepEqual(yield* deleted(ThreadId.make(`${id}:fork`)), [claimed[0]!.id]);
  }).pipe(
    Effect.provide(Layer.merge(layerRuntime("approval-file-delete"), layerAttachments)),
    Effect.scoped,
  ),
);

it.effect("refuses to hold a message whose file is already being removed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* proposeEach();
    yield* createProject();
    const { initialMessage: _initialMessage, ...thread } = create("approval-removed-file");
    yield* orchestrator.dispatch(thread);
    const { attachment } = yield* pendingUpload();
    const [id] = yield* projections.claimUnusedFiles(["earlier-file"]);
    const held = yield* Effect.exit(
      intake({
        ...send(thread.threadId, "approval-removed-file:source", sourceText),
        attachments: [{ ...attachment, id: ChatAttachmentId.make(id!) }],
      }),
    );
    assert.equal(held._tag, "Failure");
    assert.lengthOf(yield* sql`SELECT 1 FROM plugin_thread_policy_approvals`, 0);
  }).pipe(
    Effect.provide(Layer.merge(layerRuntime("approval-removed-file"), layerAttachments)),
    Effect.scoped,
  ),
);

it.effect(
  "replays a lost upload reply from the saved proposal without claiming the file again",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const fs = yield* FileSystem.FileSystem;
      yield* proposeEach();
      yield* createProject();
      const id = "approval-upload-replay";
      const { initialMessage: _initialMessage, ...thread } = create(id);
      yield* orchestrator.dispatch(thread);
      const { attachment, path } = yield* pendingUpload();
      const source = {
        ...send(thread.threadId, `${id}:source`, sourceText),
        attachments: [attachment],
      };
      const accepted = yield* intake(source);
      const { record, attachments } = yield* capturedAttachments(source.commandId);
      const files = yield* claimedFiles(thread.threadId);
      assert.lengthOf(files, 1);
      // The pending copy can be swept before the client retries.
      yield* fs.remove(path);
      const replay = yield* intake(source);
      assert.isTrue(replay.replayed);
      assert.strictEqual(replay.sequence, accepted.sequence);
      for (const conflict of [
        yield* intake({ ...source, text: "A different request." }).pipe(Effect.flip),
        yield* intake(source, "another-session").pipe(Effect.flip),
      ]) {
        assert.strictEqual(conflict._tag, "ThreadPolicyOperationError");
        if (conflict._tag === "ThreadPolicyOperationError")
          assert.strictEqual(conflict.code, "command-conflict");
      }
      assert.deepEqual(yield* claimedFiles(thread.threadId), files);
      yield* orchestrator.respondThreadPolicyApproval(response(record), scopes, principal);
      const { messages } = yield* orchestrator.getThreadProjection(thread.threadId);
      assert.deepEqual(
        messages.map((message) => message.attachments),
        [attachments],
      );
    }).pipe(
      Effect.provide(Layer.merge(layerRuntime("approval-upload-replay"), layerAttachments)),
      Effect.scoped,
    ),
);

it.effect.each([
  { end: "declined", kept: false },
  { end: "expired", kept: true },
] as const)(
  "closing an unused side chat after its held message $end: kept $kept",
  ({ end, kept }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const staged = yield* stage("approval-unused");
      const discard = (attempt: string) =>
        orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`approval-unused:${attempt}`),
          threadId: staged.scope.threadId,
          onlyIfUnused: true,
        });
      yield* discard("awaiting");
      assert.deepEqual(
        yield* orchestrator.listThreadPolicyApprovals({ scope: staged.scope }, scopes),
        [staged.approval],
      );
      // Nobody chose to drop a message whose approval ran out, so it must stay recoverable.
      if (end === "expired") yield* TestClock.adjust("24 hours");
      const { approval } = yield* orchestrator.respondThreadPolicyApproval(
        response(staged.approval, "decline"),
        scopes,
        principal,
      );
      assert.strictEqual(approval.status, end);
      yield* discard(end);
      const { thread } = yield* orchestrator.getThreadProjection(staged.scope.threadId);
      assert.strictEqual(thread.deletedAt === null, kept);
      if (kept)
        assert.isNotNull(
          yield* orchestrator.getThreadPolicyApprovalMessage(
            { scope: staged.scope, proposalId: staged.approval.id },
            scopes,
          ),
        );
    }).pipe(Effect.provide(layerRuntime("approval-unused")), Effect.scoped),
);

it.effect("leaves a proposal pending while its plugin is unavailable", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const staged = yield* stage("approval-unavailable");
    yield* Scope.close(staged.registration, Exit.void);
    const request = response(staged.approval);
    const refused = yield* orchestrator
      .respondThreadPolicyApproval(request, scopes, principal)
      .pipe(Effect.flip);
    assert.strictEqual(refused.refusal?.reason, "unavailable");
    assert.deepEqual(
      yield* orchestrator.listThreadPolicyApprovals({ scope: staged.scope }, scopes),
      [staged.approval],
    );
    yield* assertNoSourceWork(staged);
    let recalled = 0;
    yield* activate(
      () => {
        recalled += 1;
        return { type: "refused", reason: "unsupported" };
      },
      undefined,
      13,
    );
    const approved = yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal);
    assert.strictEqual(approved.approval.status, "approved");
    assert.strictEqual(recalled, 0);
  }).pipe(Effect.provide(layerRuntime("approval-unavailable")), Effect.scoped),
);

it.effect("refuses to propose for a send that needs a run or a release without approvals", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const registration = yield* proposeEach();
    yield* createProject();
    const id = "approval-unsupported";
    const { initialMessage, ...thread } = create(id);
    const initial = yield* orchestrator
      .dispatch({
        ...thread,
        commandId: CommandId.make(`${id}:with-message`),
        threadId: ThreadId.make(`${id}:with-message`),
        ...(initialMessage === undefined ? {} : { initialMessage }),
      })
      .pipe(Effect.flip);
    assert.strictEqual(initial._tag, "ThreadPolicyRefusal");
    yield* orchestrator.dispatch(thread);
    const source = send(thread.threadId, `${id}:source`, sourceText);
    const sent = yield* threads
      .sendToThread({
        projectId: thread.projectId,
        threadId: thread.threadId,
        commandId: CommandId.make(`${id}:structured`),
        messageId: MessageId.make(`${id}:structured`),
        text: sourceText,
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.flip);
    assert.strictEqual(sent._tag, "ThreadPolicyRefusal");
    const deferred = yield* orchestrator
      .dispatch({
        ...source,
        commandId: CommandId.make(`${id}:deferred`),
        dispatchMode: { type: "defer_start" },
      })
      .pipe(Effect.flip);
    assert.strictEqual(deferred._tag, "ThreadPolicyRefusal");
    yield* Scope.close(registration, Exit.void);
    yield* activate(
      () => ({ type: "needs-approval", summary: "Not supported.", plan: plan(1, []) }),
      undefined,
      12,
    );
    const older = yield* orchestrator
      .dispatch({ ...source, commandId: CommandId.make(`${id}:older`) })
      .pipe(Effect.flip);
    assert.strictEqual(older._tag, "ThreadPolicyRefusal");
    const scope = identity(thread.threadId).scope;
    assert.isEmpty(yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes));
    const projection = yield* orchestrator.getThreadProjection(thread.threadId);
    assert.isEmpty(projection.runs);
    assert.isEmpty(projection.messages);
  }).pipe(Effect.provide(layerRuntime("approval-unsupported")), Effect.scoped),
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
        const spy = rs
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

it.effect.each(["decline", "stop", "delete"] as const)(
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
      if (action === "stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("approval-host-stop:stop"),
          threadId: staged.scope.threadId,
        });
      }
      const result = yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal);
      assert.strictEqual(result.approval.status, action === "stop" ? "cancelled" : "declined");
      yield* assertNoSourceWork(staged);
      assert.strictEqual(staged.decisions(), 1);
      assert.deepEqual(
        yield* orchestrator.recoverThreadPolicyApproval(request, scopes, principal),
        { status: "committed", ...result },
      );
    }).pipe(Effect.provide(layerRuntime(`approval-host-${action}`)), Effect.scoped),
);
