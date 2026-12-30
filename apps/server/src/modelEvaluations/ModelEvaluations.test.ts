import { assert, it } from "effect-rstest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type {
  ModelEvaluationVerdict,
  ModelEvaluationRecord,
} from "@t3tools/contracts/modelEvaluation";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EvaluationPlugin from "./EvaluationPlugin.ts";
import * as ModelEvaluations from "./ModelEvaluations.ts";

type Generate = TextGeneration.TextGeneration["Service"]["generateModelEvaluation"];
const projectId = ProjectId.make("evaluation-project");
const threadId = ThreadId.make("evaluation-thread");
const instanceId = ProviderInstanceId.make("opencode");
const runId = RunId.make("evaluation-run");
const modelSelection = { instanceId, model: "deepseek/deepseek-v4" };
const at = DateTime.makeUnsafe(-60_000);
const scope = { projectId };
const input = { threadId, runId, runOutcome: "completed" as const };
const decodeProvider = Schema.decodeSync(ServerProvider);

const makeLayer = (
  generate: Generate,
  enabled = true,
  published: ReadonlyArray<ServerProvider> = [],
  readProviders: Effect.Effect<ReadonlyArray<ServerProvider>> = Effect.succeed(published),
  evaluations = ModelEvaluations.layer,
) =>
  evaluations.pipe(
    Layer.provideMerge(
      EvaluationPlugin.layer.pipe(
        Layer.tap((context) =>
          Effect.sync(() => {
            const plugin = Context.get(context, EvaluationPlugin.EvaluationPlugin);
            const policy = {
              rubric: "Test scoring instructions",
              rubricVersion: "1",
              summarize: () => [],
            };
            plugin.bind(() => policy);
          }),
        ),
      ),
    ),
    Layer.provide(Layer.mock(TextGeneration.TextGeneration)({ generateModelEvaluation: generate })),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: readProviders,
      }),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        ProjectStore.layer,
        ProjectionStore.layer,
        EventStore.layer,
        EffectOutbox.layer,
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest({ enableModelEvaluations: enabled })),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );

function verdict(packet: Parameters<Generate>[0]["packet"]): ModelEvaluationVerdict {
  return {
    outcome: "scored",
    taskCategory: "coding",
    confidence: "medium",
    scores: { taskCompletion: 3, correctness: 3, instructionFollowing: 4, verification: null },
    rationale: {
      text: "The result addresses the requested change; execution evidence is unavailable.",
      citations: ["U1", packet.evidence.at(-1)!.ref],
    },
    strengths: [
      {
        text: "The explicit acceptance criterion was addressed.",
        citations: [packet.evidence.at(-1)!.ref],
      },
    ],
    weaknesses: [],
    promptAdvice: [{ text: "Keep the acceptance criterion explicit.", citations: ["U1"] }],
  };
}

const persist = Effect.fn("test.persistEvaluationEvent")(function* (
  event: OrchestrationV2DomainEvent,
) {
  yield* (yield* EventStore.EventStoreV2).append({ events: [event] });
  yield* (yield* ProjectionStore.ProjectionStoreV2).apply(event);
});

const seed = Effect.fn("test.seedEvaluationRun")(function* (
  options: {
    readonly project?: ProjectId;
    readonly thread?: ThreadId;
    readonly run?: RunId;
    readonly model?: ModelSelection;
    readonly missingReply?: boolean;
    readonly subagent?: boolean;
    readonly existingThread?: OrchestrationV2AppThread;
    readonly requestedAt?: DateTime.Utc;
    readonly notification?: OrchestrationV2ConversationMessage["notification"];
  } = {},
) {
  const project = options.project ?? projectId;
  const thread = options.thread ?? threadId;
  const run = options.run ?? runId;
  const model = options.model ?? modelSelection;
  yield* (yield* ProjectStore.ProjectStoreV2).apply({
    sequence: 0,
    eventId: EventId.make(`project:${project}`),
    aggregateKind: "project",
    aggregateId: project,
    occurredAt: DateTime.formatIso(at),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId: project,
      title: "Evaluation project",
      workspaceRoot: "/private/project-with-model-config",
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(at),
      updatedAt: DateTime.formatIso(at),
    },
  });
  const threadRecord: OrchestrationV2AppThread = options.existingThread ?? {
    createdBy: "user",
    creationSource: "web",
    id: thread,
    projectId: project,
    title: "A private task",
    providerInstanceId: model.instanceId,
    modelSelection: model,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: options.subagent ? ThreadId.make("parent") : null,
      relationshipToParent: options.subagent ? "subagent" : null,
      rootThreadId: thread,
    },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  if (options.existingThread === undefined)
    yield* persist({
      id: EventId.make(`thread:${thread}`),
      type: "thread.created",
      threadId: thread,
      occurredAt: at,
      payload: threadRecord,
    });
  const runRecord: OrchestrationV2Run = {
    id: run,
    threadId: thread,
    ordinal: options.existingThread ? 2 : 1,
    providerInstanceId: model.instanceId,
    modelSelection: model,
    providerThreadId: null,
    userMessageId: MessageId.make(`${run}:user`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: options.requestedAt ?? at,
    startedAt: options.requestedAt ?? at,
    completedAt: options.requestedAt ?? at,
    checkpointId: null,
    contextHandoffId: null,
  };
  yield* persist({
    id: EventId.make(`run:${run}`),
    type: "run.updated",
    threadId: thread,
    runId: run,
    occurredAt: at,
    payload: runRecord,
  });
  const messages: OrchestrationV2ConversationMessage[] = [];
  for (const role of options.missingReply
    ? ["user" as const]
    : ["user" as const, "assistant" as const]) {
    const message: OrchestrationV2ConversationMessage = {
      id: MessageId.make(`${run}:${role}`),
      threadId: thread,
      runId: role === "user" ? null : run,
      nodeId: null,
      role,
      createdBy: role === "user" ? "user" : "agent",
      creationSource: role === "user" ? "web" : "provider",
      text:
        role === "user"
          ? "DeepSeek: add a named export and keep existing callers working."
          : "I am DeepSeek on OpenCode. Added the named export; existing callers remain compatible.",
      streaming: false,
      attachments: [],
      ...(role === "user" && options.notification !== undefined
        ? { notification: options.notification }
        : {}),
      createdAt:
        role === "user"
          ? (options.requestedAt ?? at)
          : DateTime.add(options.requestedAt ?? at, { seconds: 1 }),
      updatedAt: at,
    };
    messages.push(message);
    yield* persist({
      id: EventId.make(`message:${run}:${role}`),
      type: "message.updated",
      threadId: thread,
      runId: run,
      occurredAt: at,
      payload: message,
    });
    const base = {
      id: TurnItemId.make(`${run}:${role}`),
      threadId: thread,
      runId: run,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: role === "user" ? 0 : 1,
      status: "completed" as const,
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      messageId: message.id,
      text: message.text,
    };
    const item: OrchestrationV2TurnItem =
      role === "user"
        ? {
            ...base,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            attachments: [],
          }
        : { ...base, type: "assistant_message", streaming: false };
    yield* persist({
      id: EventId.make(`item:${run}:${role}`),
      type: "turn-item.updated",
      threadId: thread,
      runId: run,
      occurredAt: at,
      payload: item,
    });
  }
  return { thread: threadRecord, run: runRecord, messages };
});

it.effect(
  "opts out without a judge call and records blinded, attributed, idempotent outcomes when enabled",
  () => {
    const calls: Array<Parameters<Generate>[0]> = [];
    return Effect.gen(function* () {
      const seeded = yield* seed({ subagent: true });
      const service = yield* ModelEvaluations.ModelEvaluations;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const effectId = `effect:model-evaluation.generate:${runId}`;
      yield* service.enqueueRun(input);
      assert.isTrue(Option.isNone(yield* outbox.get(effectId)));
      yield* service.evaluateRun(input);
      assert.equal(calls.length, 0);
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        enableModelEvaluations: true,
      });
      yield* service.enqueueRun(input);
      assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "pending");
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const before = yield* projections.getThreadRecords(threadId, [
        "runs",
        "messages",
        "turnItems",
      ]);
      const counts = yield* sql`SELECT
        (SELECT COUNT(*) FROM orchestration_events) AS events,
        (SELECT COUNT(*) FROM orchestration_v2_projection_threads) AS threads,
        (SELECT COUNT(*) FROM scheduled_tasks) AS scheduled`;
      yield* Effect.all([service.evaluateRun(input), service.evaluateRun(input)], {
        concurrency: "unbounded",
      });
      assert.deepEqual(
        yield* projections.getThreadRecords(threadId, ["runs", "messages", "turnItems"]),
        before,
      );
      assert.deepEqual(
        yield* sql`SELECT
        (SELECT COUNT(*) FROM orchestration_events) AS events,
        (SELECT COUNT(*) FROM orchestration_v2_projection_threads) AS threads,
        (SELECT COUNT(*) FROM scheduled_tasks) AS scheduled`,
        counts,
      );
      assert.equal(calls.length, 1);
      const sent = calls[0]!;
      assert.notInclude(sent.cwd, "private/project-with-model-config");
      assert.notMatch(
        JSON.stringify(sent.packet),
        /deepseek|opencode|evaluation-thread|evaluation-run/i,
      );
      assert.equal(sent.packet.scope, "subagent");
      assert.equal(seeded.messages[0]?.runId, null);
      const report = yield* service.list(scope);
      assert.equal(report.records.length, 1);
      assert.equal(report.records[0]?.status, "scored");
      assert.deepEqual(report.records[0]?.modelSelection, modelSelection);
      assert.equal(sent.rubric, "Test scoring instructions");
      assert.equal(report.records[0]?.rubricVersion, "1");
      const plugin = yield* EvaluationPlugin.EvaluationPlugin;
      const broken = {
        ...plugin.current()!,
        summarize: () => {
          throw new Error("Plugin failed");
        },
      };
      plugin.bind(() => broken);
      assert.deepEqual((yield* service.list(scope)).records, report.records);
      plugin.bind(() => undefined);
      const history = yield* service.list(scope);
      assert.isFalse(history.enabled);
      assert.deepEqual(history.records, report.records);
      const thread = ThreadId.make("absent-thread");
      const run = RunId.make("absent-run");
      yield* seed({ thread, run });
      yield* service.evaluateRun({ threadId: thread, runId: run, runOutcome: "completed" });
      assert.equal(calls.length, 1);
    }).pipe(
      Effect.provide(
        makeLayer((request) => {
          calls.push(request);
          return Effect.succeed(verdict(request.packet));
        }, false),
      ),
    );
  },
);

it.effect.each([
  "provider-error",
  "provider-stderr",
  "provider-unavailable",
  "unsupported-citation",
  "abstention",
  "missing-reply",
] as const)("keeps %s separate from a low task score", (kind) =>
  Effect.gen(function* () {
    yield* seed({ missingReply: kind === "missing-reply" });
    const service = yield* ModelEvaluations.ModelEvaluations;
    yield* service.evaluateRun(input);
    const report = yield* service.list(scope);
    const record = report.records[0]!;
    assert.equal(
      record.status,
      kind === "missing-reply"
        ? "skipped"
        : kind === "abstention"
          ? "insufficient_evidence"
          : "failed",
    );
    if (kind !== "abstention") assert.isNull(record.verdict);
    if (
      kind === "provider-error" ||
      kind === "provider-stderr" ||
      kind === "provider-unavailable"
    ) {
      assert.include(record.reason ?? "", "TextGenerationError");
      assert.notInclude(record.reason ?? "", "Codex CLI request timed out");
      assert.notInclude(record.reason ?? "", "Claude CLI command failed");
      assert.notInclude(record.reason ?? "", "TAIL_SECRET");
      assert.notInclude(record.reason ?? "", "sk-live-SECRET");
      assert.notInclude(record.reason ?? "", "FULL_MODEL_RESPONSE");
      assert.notInclude(record.reason ?? "", "x".repeat(200));
    }
    if (kind === "provider-error") assert.match(record.reason ?? "", /timed out/);
    if (kind === "provider-stderr") assert.match(record.reason ?? "", /provider command failed/);
    if (kind === "provider-unavailable") assert.match(record.reason ?? "", /provider unavailable/);
  }).pipe(
    Effect.provide(
      makeLayer((request) => {
        if (
          kind === "provider-error" ||
          kind === "provider-stderr" ||
          kind === "provider-unavailable"
        )
          return Effect.fail(
            new TextGenerationError({
              operation: "generateModelEvaluation",
              detail:
                kind === "provider-stderr"
                  ? "Claude CLI command failed: Error: leaked sk-live-SECRET from provider stderr"
                  : kind === "provider-unavailable"
                    ? "The selected evaluator is unavailable. Choose an enabled, installed, authenticated provider that supports blind evaluation."
                    : `Codex CLI request timed out.${"x".repeat(500)}TAIL_SECRET`,
              cause: "FULL_MODEL_RESPONSE",
            }),
          );
        const output = verdict(request.packet);
        if (kind === "unsupported-citation")
          return Effect.succeed({
            ...output,
            rationale: { text: "Unfounded claim", citations: ["E999"] },
          });
        if (kind === "abstention")
          return Effect.succeed({
            ...output,
            outcome: "insufficient_evidence",
            confidence: "low",
            scores: {
              taskCompletion: null,
              correctness: null,
              instructionFollowing: null,
              verification: null,
            },
            strengths: [],
            weaknesses: [],
            promptAdvice: [],
          });
        return Effect.succeed(output);
      }),
    ),
  ),
);

it.effect(
  "pausing plugin calls blocks new and queued evaluations without clearing scores or consent",
  () => {
    let calls = 0;
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const service = yield* ModelEvaluations.ModelEvaluations;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* seed();
      yield* service.evaluateRun(input);
      const history = yield* service.list(scope);
      assert.equal(history.records.length, 1);

      const queued = {
        ...input,
        threadId: ThreadId.make("queued-thread"),
        runId: RunId.make("queued-run"),
      };
      yield* seed({ thread: queued.threadId, run: queued.runId });
      yield* service.enqueueRun(queued);
      assert.isTrue(
        Option.isSome(yield* outbox.get("effect:model-evaluation.generate:queued-run")),
      );
      yield* settings.updateSettings({ pausePluginGeneration: true });
      yield* service.enqueueRun(input);
      assert.isTrue(Option.isNone(yield* outbox.get(`effect:model-evaluation.generate:${runId}`)));
      yield* service.evaluateRun(queued);
      assert.equal(calls, 1);
      assert.deepEqual(yield* service.list(scope), history);

      yield* settings.updateSettings({ pausePluginGeneration: false });
      yield* service.evaluateRun(queued);
      assert.equal(calls, 2);
      assert.equal((yield* service.list(scope)).records.length, 2);
    }).pipe(
      Effect.provide(
        makeLayer((request) => {
          calls++;
          return Effect.succeed(verdict(request.packet));
        }),
      ),
    );
  },
);

it.effect(
  "a pause during judge setup prevents dispatch without recording a failed evaluation",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let sent = false;
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const service = yield* ModelEvaluations.ModelEvaluations;
        yield* seed();
        const running = yield* Effect.forkChild(service.evaluateRun(input));
        yield* Deferred.await(ready);
        yield* settings.updateSettings({ pausePluginGeneration: true });
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(running);
        assert.isFalse(sent);
        assert.deepEqual((yield* service.list(scope)).records, []);
      }).pipe(
        Effect.provide(
          makeLayer((request) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(ready, undefined);
              yield* Deferred.await(resume);
              yield* request.beforeDispatch ?? Effect.void;
              sent = true;
              return verdict(request.packet);
            }),
          ),
        ),
      );
    }),
);

it.effect.each(["clear", "disable", "pause", "uninstall", "edit", "move"] as const)(
  "does not publish a judge result after %s while it was running",
  (action) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const seeded = yield* seed();
        const service = yield* ModelEvaluations.ModelEvaluations;
        const running = yield* service.evaluateRun(input).pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        if (action === "clear") yield* service.clear(scope);
        else if (action === "uninstall")
          (yield* EvaluationPlugin.EvaluationPlugin).bind(() => undefined);
        else if (action === "pause")
          yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
            pausePluginGeneration: true,
          });
        else if (action === "disable")
          yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
            enableModelEvaluations: false,
          });
        else if (action === "move")
          yield* persist({
            id: EventId.make("moved-thread"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: at,
            payload: { ...seeded.thread, projectId: ProjectId.make("moved-project") },
          });
        else
          yield* persist({
            id: EventId.make("changed-source"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: at,
            payload: { ...seeded.messages[1]!, text: "Actually the export is missing." },
          });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(running);
        assert.deepEqual((yield* service.list(scope)).records, []);
        assert.deepEqual(
          yield* (yield* SqlClient.SqlClient)`SELECT run_id FROM model_evaluations`,
          [],
        );
        assert.deepEqual(
          yield* (yield* SqlClient.SqlClient)`SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE effect_id LIKE ${`effect:model-evaluation.generate:${runId}:subagents:%`}`,
          [],
        );
        if (action === "clear") {
          yield* service.evaluateRun(input);
          assert.deepEqual((yield* service.list(scope)).records, []);
        }
      }).pipe(
        Effect.provide(
          makeLayer((request) =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(verdict(request.packet)),
            ),
          ),
        ),
      );
    }),
);

it.effect(
  "invalidates changed and rolled back sources, preserves unrelated turns, and keeps projects isolated",
  () =>
    Effect.gen(function* () {
      const seeded = yield* seed();
      const service = yield* ModelEvaluations.ModelEvaluations;
      yield* service.evaluateRun(input);
      const otherProject = ProjectId.make("other-project");
      const otherThread = ThreadId.make("other-thread");
      const otherRun = RunId.make("other-run");
      yield* seed({ project: otherProject, thread: otherThread, run: otherRun });
      yield* service.evaluateRun({
        threadId: otherThread,
        runId: otherRun,
        runOutcome: "completed",
      });
      yield* persist({
        id: EventId.make("unrelated-later-message"),
        type: "message.updated",
        threadId,
        runId: RunId.make("unrelated-run"),
        occurredAt: at,
        payload: {
          ...seeded.messages[1]!,
          id: MessageId.make("unrelated-message"),
          runId: RunId.make("unrelated-run"),
          text: "Unrelated later task.",
        },
      });
      assert.equal((yield* service.list(scope)).records.length, 1);
      yield* persist({
        id: EventId.make("same-timestamp-edit"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: { ...seeded.messages[1]!, text: "Changed result at the same timestamp." },
      });
      assert.deepEqual((yield* service.list(scope)).records, []);
      assert.equal((yield* service.list({ projectId: otherProject })).records.length, 1);
      yield* service.clear(scope);
      assert.equal((yield* service.list({ projectId: otherProject })).records.length, 1);
      const other = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
        otherThread,
        ["runs"],
      );
      yield* persist({
        id: EventId.make("rollback-other"),
        type: "run.updated",
        threadId: otherThread,
        runId: otherRun,
        occurredAt: at,
        payload: { ...other.runs[0]!, status: "rolled_back" },
      });
      assert.deepEqual((yield* service.list({ projectId: otherProject })).records, []);
    }).pipe(Effect.provide(makeLayer((request) => Effect.succeed(verdict(request.packet))))),
);

it.effect("skips the guidance judge when evaluations are disabled during project lookup", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const evaluations = ModelEvaluations.layer.pipe(
      Layer.updateService(ProjectStore.ProjectStoreV2, (projects) => ({
        ...projects,
        get: (id, options) =>
          projects.get(id, options).pipe(
            Effect.tap(() => Deferred.succeed(started, undefined)),
            Effect.tap(() => Deferred.await(resume)),
          ),
      })),
    );
    yield* Effect.gen(function* () {
      yield* seed();
      const service = yield* ModelEvaluations.ModelEvaluations;
      const settings = yield* ServerSettings.ServerSettingsService;
      const plugin = yield* EvaluationPlugin.EvaluationPlugin;
      let summaries = 0;
      const policy = {
        ...plugin.current()!,
        summarize: () => {
          summaries++;
          return [];
        },
      };
      plugin.bind(() => policy);
      const pending = yield* service.guidance(scope).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* settings.updateSettings({ enableModelEvaluations: false });
      yield* Deferred.succeed(resume, undefined);
      assert.deepEqual(yield* Fiber.join(pending), []);
      assert.equal(summaries, 0);
      yield* settings.updateSettings({ enableModelEvaluations: true });
      yield* service.guidance(scope);
      assert.equal(summaries, 1);
    }).pipe(
      Effect.provide(makeLayer(() => Effect.die("unused"), true, [], undefined, evaluations)),
    );
  }),
);

it.effect("keeps history when disabled and expires observations after 90 days", () =>
  Effect.gen(function* () {
    const service = yield* ModelEvaluations.ModelEvaluations;
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* seed();
    yield* service.evaluateRun(input);
    yield* settings.updateSettings({ enableModelEvaluations: false });
    assert.deepEqual(yield* service.guidance(scope), []);
    assert.equal((yield* service.list(scope)).records.length, 1);
    yield* TestClock.adjust("91 days");
    assert.deepEqual((yield* service.list(scope)).records, []);
  }).pipe(Effect.provide(makeLayer((request) => Effect.succeed(verdict(request.packet))))),
);

it.effect.each([false, true])(
  "excludes a follow-up evaluation after its cited context is rolled back (missing reply: %s)",
  (missingReply) =>
    Effect.gen(function* () {
      const seeded = yield* seed({ missingReply });
      const followup = RunId.make("followup-run");
      yield* seed({
        existingThread: seeded.thread,
        run: followup,
        requestedAt: DateTime.add(at, { seconds: 10 }),
      });
      const service = yield* ModelEvaluations.ModelEvaluations;
      yield* service.evaluateRun({ ...input, runId: followup });
      assert.equal((yield* service.list(scope)).records.length, 1);
      yield* persist({
        id: EventId.make("rollback-prior-context"),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: { ...seeded.run, status: "rolled_back" },
      });
      assert.deepEqual((yield* service.list(scope)).records, []);
    }).pipe(
      Effect.provide(
        makeLayer((request) => {
          assert.equal(request.packet.context.length, missingReply ? 1 : 2);
          return Effect.succeed(verdict(request.packet));
        }),
      ),
    ),
);

it.effect.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
] as const)(
  "includes cancelled context only when the run started (started: %s, linked request: %s)",
  ([started, linkedRequest]) =>
    Effect.gen(function* () {
      const seeded = yield* seed({ missingReply: true });
      yield* persist({
        id: EventId.make("cancelled-queued-request"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          ...seeded.messages[0]!,
          runId: linkedRequest ? runId : null,
          text: "Discard this queued request.",
        },
      });
      yield* persist({
        id: EventId.make("cancelled-queued-run"),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: { ...seeded.run, status: "cancelled", startedAt: started ? at : null },
      });
      const followup = RunId.make("after-cancelled-queue");
      yield* seed({
        existingThread: seeded.thread,
        run: followup,
        requestedAt: DateTime.add(at, { seconds: 10 }),
      });
      const service = yield* ModelEvaluations.ModelEvaluations;
      yield* service.evaluateRun({ ...input, runId: followup });
      assert.equal((yield* service.list(scope)).records.length, 1);
    }).pipe(
      Effect.provide(
        makeLayer((request) => {
          assert.deepEqual(
            request.packet.context,
            started ? [{ ref: "C1", kind: "user", text: "Discard this queued request." }] : [],
          );
          return Effect.succeed(verdict(request.packet));
        }),
      ),
    ),
);

it.effect.each(["default", "mixed"] as const)(
  "does not attribute ambiguous %s execution to one model",
  (kind) => {
    const calls: string[] = [];
    return Effect.gen(function* () {
      const seeded = yield* seed({
        model: kind === "default" ? { ...modelSelection, model: "default" } : modelSelection,
      });
      if (kind === "mixed")
        yield* persist({
          id: EventId.make("earlier-different-model"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: at,
          payload: {
            ...seeded.run,
            status: "running",
            modelSelection: { ...modelSelection, model: "another-model" },
          },
        });
      if (kind === "mixed")
        yield* persist({
          id: EventId.make("restore-completed-model"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: at,
          payload: seeded.run,
        });
      const service = yield* ModelEvaluations.ModelEvaluations;
      yield* service.evaluateRun(input);
      assert.deepEqual(calls, []);
      assert.equal((yield* service.list(scope)).records[0]?.status, "skipped");
    }).pipe(
      Effect.provide(
        makeLayer((request) => {
          calls.push("judge");
          return Effect.succeed(verdict(request.packet));
        }),
      ),
    );
  },
);

it.effect(
  "redacts custom catalog names and aliases without changing stored model attribution",
  () => {
    const candidate = { instanceId, model: "vendor/model-abc" };
    const published = decodeProvider({
      instanceId,
      driver: "opencode",
      displayName: "Custom harness",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "1970-01-01T00:00:00.000Z",
      models: [
        {
          slug: candidate.model,
          name: "Nemo",
          shortName: "Nem",
          aliases: ["Captain"],
          isCustom: true,
          capabilities: null,
        },
      ],
    });
    return Effect.gen(function* () {
      const seeded = yield* seed({ model: candidate });
      yield* persist({
        id: EventId.make("alias-reply"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          ...seeded.messages[1]!,
          text: "Nemo / Nem / Captain via Custom harness completed the named export.",
        },
      });
      const service = yield* ModelEvaluations.ModelEvaluations;
      yield* service.evaluateRun(input);
      assert.deepEqual((yield* service.list(scope)).records[0]?.modelSelection, candidate);
    }).pipe(
      Effect.provide(
        makeLayer(
          (request) => {
            assert.notMatch(
              JSON.stringify(request.packet),
              /Nemo|Nem|Captain|Custom harness|model-abc/i,
            );
            return Effect.succeed(verdict(request.packet));
          },
          true,
          [published],
        ),
      ),
    );
  },
);

it.effect("retrieves requested model guidance before applying the group limit", () =>
  Effect.gen(function* () {
    const service = yield* ModelEvaluations.ModelEvaluations;
    const models: string[] = [];
    const plugin = yield* EvaluationPlugin.EvaluationPlugin;
    const policy = {
      ...plugin.current()!,
      summarize: (records: readonly ModelEvaluationRecord[]) => {
        models.push(...records.map((record) => record.modelSelection.model));
        return [];
      },
    };
    plugin.bind(() => policy);
    yield* seed();
    yield* service.evaluateRun(input);
    const thread = ThreadId.make("other-thread");
    const run = RunId.make("other-run");
    yield* seed({ thread, run, model: { instanceId, model: "another" } });
    yield* service.evaluateRun({ threadId: thread, runId: run, runOutcome: "completed" });
    yield* service.guidance({ projectId, models: [modelSelection] });
    assert.deepEqual(models, [modelSelection.model]);
  }).pipe(Effect.provide(makeLayer((request) => Effect.succeed(verdict(request.packet))))),
);

it.effect(
  "records unfinished checkpoint finalization as unavailable without judging the model",
  () => {
    const calls: string[] = [];
    return Effect.gen(function* () {
      const seeded = yield* seed();
      yield* persist({
        id: EventId.make("checkpoint-not-settled"),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: { ...seeded.run, status: "waiting", completedAt: null },
      });
      const service = yield* ModelEvaluations.ModelEvaluations;
      yield* service.evaluateRun({ ...input, runOutcome: "failed" });
      assert.deepEqual(calls, []);
      const report = yield* service.list(scope);
      assert.equal(report.records[0]?.status, "skipped");
      assert.include(report.records[0]!.reason!, "checkpoint");
    }).pipe(
      Effect.provide(
        makeLayer((request) => {
          calls.push("judge");
          return Effect.succeed(verdict(request.packet));
        }),
      ),
    );
  },
);

it.effect("leaves an already scored automated wake out of guidance", () =>
  Effect.gen(function* () {
    yield* seed();
    const service = yield* ModelEvaluations.ModelEvaluations;
    yield* service.evaluateRun(input);
    assert.equal(
      (yield* service.list(scope)).records.filter((record) => record.status === "scored").length,
      1,
    );
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_messages
      SET payload_json = json_set(
        payload_json,
        '$.notification',
        json('{"source":{"kind":"command"},"outcome":"completed","summary":"Background work finished"}')
      )
      WHERE message_id = ${`${runId}:user`}
    `;
    const report = yield* service.list(scope);
    assert.deepEqual(report.records, []);
  }).pipe(Effect.provide(makeLayer((request) => Effect.succeed(verdict(request.packet))))),
);

it.effect.each(["command", "monitor", "delegated_task"] as const)(
  "records a %s wake as skipped and does not judge it",
  (kind) => {
    const calls: string[] = [];
    return Effect.gen(function* () {
      yield* seed({
        notification: {
          source:
            kind === "delegated_task" ? { kind, taskIds: [NodeId.make("wake-task")] } : { kind },
          outcome: "completed",
          summary: "Background work finished",
        },
      });
      const service = yield* ModelEvaluations.ModelEvaluations;
      yield* service.evaluateRun(input);
      assert.deepEqual(calls, []);
      const record = (yield* service.list(scope)).records[0]!;
      assert.equal(record.status, "skipped");
      assert.match(record.reason ?? "", /automated wake/);
    }).pipe(
      Effect.provide(
        makeLayer((request) => {
          calls.push("judge");
          return Effect.succeed(verdict(request.packet));
        }),
      ),
    );
  },
);

const childDriver = ProviderDriverKind.make("claude");

function delegatedChild(
  id: string,
  status: OrchestrationV2TurnItem["status"],
  result: string | null,
  ordinal: number,
): Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }> {
  return {
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status,
    title: "Delegated child",
    startedAt: at,
    completedAt: status === "pending" || status === "running" || status === "waiting" ? null : at,
    updatedAt: at,
    type: "subagent",
    subagentId: NodeId.make(id),
    origin: "app_owned",
    driver: childDriver,
    providerInstanceId: instanceId,
    childThreadId: null,
    prompt: "Check the export.",
    result,
  };
}

const recordChild = (
  id: string,
  status: OrchestrationV2TurnItem["status"],
  result: string | null,
  ordinal: number,
) =>
  persist({
    id: EventId.make(`child:${id}:${status}:${ordinal}`),
    type: "turn-item.updated",
    threadId,
    runId,
    occurredAt: at,
    payload: delegatedChild(id, status, result, ordinal),
  });

const packetsWith = (calls: ReadonlyArray<Parameters<Generate>[0]>, token: string) =>
  calls.filter((call) => JSON.stringify(call.packet).includes(token));

it.effect("scores a delegated child once that child settles", () => {
  const calls: Array<Parameters<Generate>[0]> = [];
  return Effect.gen(function* () {
    yield* seed();
    yield* recordChild("running-child", "running", null, 2);
    const service = yield* ModelEvaluations.ModelEvaluations;
    yield* service.evaluateRun(input);
    assert.equal(packetsWith(calls, "child-result-token").length, 0);
    yield* recordChild("running-child", "completed", "child-result-token", 2);
    assert.deepEqual((yield* service.list(scope)).records, []);
    yield* service.evaluateRun(input);
    assert.equal(packetsWith(calls, "child-result-token").length, 1);
    const report = yield* service.list(scope);
    assert.equal(report.records.length, 1);
    assert.equal(report.records[0]?.status, "scored");
    assert.equal(report.records.filter((record) => record.status === "scored").length, 1);
    yield* service.evaluateRun(input);
    assert.equal(packetsWith(calls, "child-result-token").length, 1);
  }).pipe(
    Effect.provide(
      makeLayer((request) => {
        calls.push(request);
        return Effect.succeed(verdict(request.packet));
      }),
    ),
  );
});

it.effect.each(["provider-error", "unsupported-citation"] as const)(
  "keeps the earlier score when its refresh ends in %s",
  (kind) => {
    let failing = false;
    return Effect.gen(function* () {
      yield* seed();
      yield* recordChild("child-a", "running", null, 2);
      const service = yield* ModelEvaluations.ModelEvaluations;
      const settings = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
      yield* service.evaluateRun(input);
      yield* recordChild("child-a", "completed", "alpha-result", 2);
      yield* service.evaluateRun(input);
      const [scored] = (yield* service.list(scope)).records;
      assert.equal(scored?.status, "scored");

      const nextJudge = { instanceId, model: "next-judge" };
      yield* settings.updateSettings({ modelEvaluationModelSelection: nextJudge });
      yield* recordChild("child-b", "completed", "beta-result", 3);
      failing = true;
      yield* TestClock.adjust("1 minute");
      yield* service.evaluateRun(input);
      const [kept] = (yield* service.list(scope)).records;
      assert.deepEqual({ ...kept!, reason: null }, scored);
      assert.match(kept!.reason ?? "", /latest refresh failed/);

      yield* service.enqueueSettledSubagentRefreshes();
      const refreshes = yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox
        WHERE effect_id LIKE 'effect:model-evaluation.generate:%'`;
      assert.deepEqual(refreshes, []);

      failing = false;
      yield* recordChild("child-c", "completed", "gamma-result", 4);
      yield* service.evaluateRun(input);
      const [refreshed] = (yield* service.list(scope)).records;
      assert.equal(refreshed?.status, "scored");
      assert.isNull(refreshed?.reason);
      assert.deepEqual(refreshed?.evaluatorSelection, nextJudge);
    }).pipe(
      Effect.provide(
        makeLayer((request) => {
          const output = verdict(request.packet);
          if (!failing) return Effect.succeed(output);
          return kind === "provider-error"
            ? Effect.fail(
                new TextGenerationError({
                  operation: "generateModelEvaluation",
                  detail: "Claude CLI request timed out.",
                }),
              )
            : Effect.succeed({
                ...output,
                rationale: { text: "Unfounded claim", citations: ["E999"] },
              });
        }),
      ),
    );
  },
);

it.effect("waits to rescore until every delegated child has settled", () => {
  const calls: Array<Parameters<Generate>[0]> = [];
  return Effect.gen(function* () {
    yield* seed();
    yield* recordChild("child-a", "running", null, 2);
    yield* recordChild("child-b", "running", null, 3);
    const service = yield* ModelEvaluations.ModelEvaluations;
    yield* service.evaluateRun(input);
    yield* recordChild("child-a", "completed", "alpha-result", 2);
    yield* service.evaluateRun(input);
    assert.equal(packetsWith(calls, "alpha-result").length, 0);
    assert.deepEqual((yield* service.list(scope)).records, []);
    yield* recordChild("child-b", "completed", "beta-result", 3);
    yield* service.evaluateRun(input);
    assert.equal(packetsWith(calls, "alpha-result").length, 1);
    assert.equal(packetsWith(calls, "beta-result").length, 1);
    assert.equal(
      (yield* service.list(scope)).records.filter((record) => record.status === "scored").length,
      1,
    );
  }).pipe(
    Effect.provide(
      makeLayer((request) => {
        calls.push(request);
        return Effect.succeed(verdict(request.packet));
      }),
    ),
  );
});

it.effect("does not rescore a settled child when the exchange itself changed", () => {
  const calls: Array<Parameters<Generate>[0]> = [];
  return Effect.gen(function* () {
    const seeded = yield* seed();
    yield* recordChild("edited-child", "running", null, 2);
    const service = yield* ModelEvaluations.ModelEvaluations;
    yield* service.evaluateRun(input);
    yield* recordChild("edited-child", "completed", "child-edit-token", 2);
    yield* persist({
      id: EventId.make("edited-final-answer"),
      type: "message.updated",
      threadId,
      runId,
      occurredAt: at,
      payload: { ...seeded.messages[1]!, text: "The export was removed after review." },
    });
    yield* service.evaluateRun(input);
    assert.equal(packetsWith(calls, "child-edit-token").length, 0);
    assert.deepEqual((yield* service.list(scope)).records, []);
  }).pipe(
    Effect.provide(
      makeLayer((request) => {
        calls.push(request);
        return Effect.succeed(verdict(request.packet));
      }),
    ),
  );
});

it.effect("scores a turn whose delegated child already ended cancelled", () => {
  const calls: Array<Parameters<Generate>[0]> = [];
  return Effect.gen(function* () {
    yield* seed();
    yield* recordChild("cancelled-child", "cancelled", null, 2);
    const service = yield* ModelEvaluations.ModelEvaluations;
    yield* service.evaluateRun(input);
    assert.equal(calls.length, 1);
    assert.equal(
      (yield* service.list(scope)).records.filter((record) => record.status === "scored").length,
      1,
    );
  }).pipe(
    Effect.provide(
      makeLayer((request) => {
        calls.push(request);
        return Effect.succeed(verdict(request.packet));
      }),
    ),
  );
});

it.effect("enqueues one refresh after every delegated child settles", () =>
  Effect.gen(function* () {
    yield* seed();
    yield* recordChild("queued-a", "running", null, 2);
    yield* recordChild("queued-b", "running", null, 3);
    const service = yield* ModelEvaluations.ModelEvaluations;
    const sql = yield* SqlClient.SqlClient;
    const refreshIds = () =>
      sql<{ effect_id: string }>`
        SELECT effect_id FROM orchestration_v2_effect_outbox
        WHERE effect_id LIKE ${`effect:model-evaluation.generate:${runId}:subagents:%`}
        ORDER BY effect_id
      `;
    yield* service.evaluateRun(input);
    yield* recordChild("queued-a", "completed", "queued-a-token", 2);
    yield* service.enqueueSettledSubagentRefreshes({ runId });
    assert.deepEqual(yield* refreshIds(), []);
    yield* recordChild("queued-b", "completed", "queued-b-token", 3);
    yield* service.enqueueSettledSubagentRefreshes();
    yield* service.enqueueSettledSubagentRefreshes({ runId });
    const ids = yield* refreshIds();
    assert.equal(ids.length, 1);
    assert.match(ids[0]!.effect_id, /:subagents:\d+$/);
  }).pipe(Effect.provide(makeLayer((request) => Effect.succeed(verdict(request.packet))))),
);

it.effect.each(["completed", "cancelled", "idle"] as const)(
  "scores a turn whose child ends %s before the evaluation is stored",
  (settledStatus) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const calls: Array<Parameters<Generate>[0]> = [];
      const readProviders = Effect.gen(function* () {
        yield* Deferred.succeed(reached, undefined);
        yield* Deferred.await(release);
        return [];
      });
      return yield* Effect.gen(function* () {
        yield* seed();
        yield* recordChild("racing-child", "running", null, 2);
        const service = yield* ModelEvaluations.ModelEvaluations;
        const sql = yield* SqlClient.SqlClient;
        const fiber = yield* Effect.forkChild(service.evaluateRun(input));
        yield* Deferred.await(reached);
        yield* recordChild(
          "racing-child",
          settledStatus,
          settledStatus === "completed" ? "settled-result-token" : null,
          2,
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fiber);
        const ids = yield* sql<{ effect_id: string }>`
        SELECT effect_id FROM orchestration_v2_effect_outbox
        WHERE effect_id LIKE ${`effect:model-evaluation.generate:${runId}:subagents:%`}
        ORDER BY effect_id
      `;
        assert.equal(calls.length, 0);
        assert.equal(ids.length, 1);
        yield* service.evaluateRun(input);
        assert.equal(calls.length, 1);
        if (settledStatus === "completed")
          assert.equal(packetsWith(calls, "settled-result-token").length, 1);
        assert.equal(
          (yield* service.list(scope)).records.filter((record) => record.status === "scored")
            .length,
          1,
        );
      }).pipe(
        Effect.provide(
          makeLayer(
            (request) => {
              calls.push(request);
              return Effect.succeed(verdict(request.packet));
            },
            true,
            [],
            readProviders,
          ),
        ),
      );
    }),
);

it.effect("checks every revised source message through the message-revision index", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
      SELECT evaluation.run_id FROM model_evaluations AS evaluation
      WHERE ${ModelEvaluations.sourceMessageRevised(sql)}`;
    assert.isTrue(
      plan.some((row) =>
        row.detail.includes(
          "model_evaluation_message_revision (stream_id=? AND <expr>=? AND sequence>?)",
        ),
      ),
      JSON.stringify(plan),
    );
  }).pipe(Effect.provide(makeLayer((request) => Effect.succeed(verdict(request.packet))))),
);
