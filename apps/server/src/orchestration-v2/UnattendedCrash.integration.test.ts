import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  type RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { FeatureContextDeclaration } from "@t3tools/plugin-api/feature-context";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { summaryToolText } from "@t3tools/provider-core/server/conversationEvidence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import effectPackageJson from "effect/package.json" with { type: "json" };

import * as ServerConfig from "../config.ts";
import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { awaitProviderTurn, awaitRunStatus } from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ContextCoordinator from "../plugins/ContextCoordinator.ts";
import * as ContextDeliveryStore from "../plugins/ContextDeliveryStore.ts";
import * as ContextRegistry from "../plugins/ContextRegistry.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { UNATTENDED_PROMPT_WAKE_PREFIX } from "./UnattendedPrompt.ts";
import { reportUnattendedPrompt } from "./UnattendedPromptReport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";

const environmentId = EnvironmentId.make("context-delivery-environment");
const projectId = ProjectId.make("context-delivery-project");
const threadId = ThreadId.make("context-delivery-thread");
const modelSelection = {
  instanceId: ProviderInstanceId.make("context-delivery-provider"),
  model: "context-delivery-model",
};
const targetId = ThreadId.make("unattended-target-thread");
const LAST_LINE = "Do this exactly once.";
const PROMPT = `Update the changelog, and check every entry.\n${LAST_LINE}`;
const image = {
  type: "image",
  id: "cut-image",
  name: "cut.png",
  mimeType: "image/png",
  sizeBytes: 42,
} as const;
const WAKE = "was cut when T3 Code restarted";
const NOTE = "Project note: keep changes small.";
const declaration: FeatureContextDeclaration = {
  localId: "note",
  version: 1,
  order: 0,
  policy: "required",
  maxTokens: 4_096,
  phases: ["start", "steer"],
};
const release: FeaturePluginRelease = {
  format: 25,
  pluginId: "example/context-delivery",
  releaseId: "context-v1",
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
  reactVersion: "19.2.4",
  operations: [],
  contributions: [],
  artifacts: { node: { entry: "https://plugins.example.test/mf-manifest.json", expose: "./f" } },
  contexts: [declaration],
};

/** One host process with the real coordinator, receipts and outbox over the given database. */
const layerHost = (filename: string, providers: ProviderLayer, hasPlugin = true) => {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  );
  const identity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const registry = Layer.effect(
    ContextRegistry.ContextRegistry,
    Effect.gen(function* () {
      const contexts = yield* ContextRegistry.ContextRegistry;
      yield* contexts.configure({
        format: 1,
        plugins: hasPlugin ? [{ enabled: true, release }] : [],
      });
      if (hasPlugin)
        yield* contexts.register({
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          generation: "generation-1",
          declaration,
          implementation: {
            declaration,
            collect: () =>
              Effect.succeed([
                { localId: "note", sourceId: "project-note", sourceRevision: "7", text: NOTE },
              ]),
            revalidate: () => Effect.succeed(true),
          },
          invocation: ({ scope }) => ({
            scope,
            readNativeSession: Effect.die("This contributor reads no native session."),
            readDeliveries: Effect.die("This contributor reads no receipts."),
            queryDeliveries: () => Effect.die("This contributor reads no receipts."),
            readDeliveryObservations: () => Effect.die("This contributor reads no receipts."),
            readDomainSnapshot: () => Effect.die("This contributor reads no domain."),
          }),
          isCurrent: () => true,
        });
      yield* contexts.finish;
      return contexts;
    }),
  ).pipe(Layer.provide(ContextRegistry.layer), Layer.orDie);
  const deliveries = ContextDeliveryStore.layer.pipe(
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(database),
  );
  return ProviderReplayHarness.layerWithRegistry({ name: "context-delivery" }, providers, {
    databaseLayer: database,
    runEffectWorker: false,
    continueThreadsAfterServerUpdate: true,
    // The worker drops a steer's follow-up when its provider instance is disabled.
    settings: {
      providerInstances: {
        [modelSelection.instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    },
  }).pipe(
    Layer.provideMerge(
      ContextCoordinator.layer.pipe(
        Layer.provide(registry),
        Layer.provideMerge(Layer.mergeAll(deliveries, identity)),
      ),
    ),
    Layer.provideMerge(database),
  );
};
type Provider = Effect.Success<ReturnType<typeof makeControlledProvider>>;
type ProviderLayer = Provider["layer"];

const createThread = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const api = yield* Orchestrator.OrchestratorV2;
  const now = yield* DateTime.now;
  const occurredAt = DateTime.formatIso(now);
  const commandId = CommandId.make("context-delivery:project");
  yield* sink.commitProjectCommand({
    commandId,
    commandType: "project.create",
    projectId,
    acceptedAt: now,
    event: {
      eventId: EventId.make("context-delivery:project-created"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt,
      type: "project.created",
      payload: {
        projectId,
        title: "Context delivery",
        workspaceRoot: "/fixture/context-delivery",
        defaultModelSelection: null,
        scripts: [],
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    },
  });
  for (const id of [threadId, targetId])
    yield* api.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${id}:create`),
      threadId: id,
      projectId,
      createdBy: "user",
      creationSource: "web",
      title: "Context delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
});

const send = (
  id: string,
  text: string,
  overrides: Partial<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = {},
) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`${id}:send`),
    threadId,
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(`${id}:message`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    ...overrides,
  }) satisfies OrchestrationV2Command;

const delegate = Effect.fn("delegate")(function* (parent: OrchestrationV2Run) {
  const api = yield* Orchestrator.OrchestratorV2;
  yield* api.dispatch({
    type: "delegated_task.request",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("unattended:delegate"),
    parentThreadId: threadId,
    parentRunId: parent.id,
    parentNodeId: parent.rootNodeId!,
    task: PROMPT,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
  });
  return (yield* api.getThreadProjection(threadId)).subagents[0]!.childThreadId!;
});

const drain = EffectWorker.OrchestrationEffectWorkerV2.use((worker) => worker.drain());

const temporaryDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return `${yield* fs.makeTempDirectoryScoped()}/state.sqlite`;
}).pipe(Effect.provide(NodeServices.layer));

const kinds = ["agent-sent", "delegated", "scheduled"] as const;
const crashes = [
  // The start is saved, and no provider has been asked.
  { at: "before handover", plugin: false },
  // The provider has the prompt, and T3 has no answer yet.
  { at: "before the answer", plugin: false },
  { at: "before the answer", plugin: true },
  // The provider's turn is recorded.
  { at: "after the answer", plugin: false },
  { at: "before the answer, twice", plugin: false },
  // The first recovery ended the run, and stopped before it told the parent.
  { at: "before the answer, then before the wake", plugin: false },
] as const;
/** What the sending thread is doing when the wake is due, and whether it may be woken. */
const senders = [
  { sender: "busy", woken: true },
  { sender: "cut by the same restart", woken: true },
  { sender: "archived", woken: false },
  { sender: "deleted", woken: false },
  { sender: "settled", woken: false },
  { sender: "stopped", woken: false },
  { sender: "the same thread", woken: false },
] as const;
const cases = [
  ...kinds.flatMap((kind) =>
    crashes.map((crash) => ({ kind, ...crash, sender: "idle" as const, woken: true })),
  ),
  ...senders.map((sender) => ({
    kind: "agent-sent" as const,
    at: "before the answer" as const,
    plugin: false,
    ...sender,
  })),
];

it.live.each(cases)(
  "runs an unattended prompt once or tells someone: $kind, crash $at, plugin context $plugin, sender $sender",
  ({ kind, at, plugin, sender, woken }) =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      const copies: Array<string> = [];
      const wakes: Array<string> = [];
      const toSender: Array<string> = [];
      let started: Array<{ readonly runId: RunId; readonly to: ThreadId }> = [];
      let hold = at.startsWith("before the answer");
      let entered = yield* Deferred.make<void>();
      const provider = yield* makeControlledProvider(modelSelection.instanceId, {
        beforeStart: ({ runId, threadId: to, message }) =>
          Effect.suspend(() => {
            const isPrompt = message.text.endsWith(LAST_LINE);
            if (isPrompt) copies.push(runId);
            if (to === threadId) toSender.push(message.text);
            if (
              kind === "delegated"
                ? to === threadId && message.text.includes("Delegated task ")
                : message.text.includes(WAKE)
            )
              wakes.push(message.text);
            if (isPrompt && hold)
              return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
            started.push({ runId, to });
            return Effect.void;
          }),
      });
      const crash = (to: string) =>
        SqlClient.SqlClient.use((sql) => sql`VACUUM INTO ${to}`).pipe(Effect.asVoid);
      const host = (file: string) => layerHost(file, provider.layer, plugin);

      const child = yield* Effect.gen(function* () {
        const api = yield* Orchestrator.OrchestratorV2;
        yield* createThread;
        let target = targetId;
        if (kind === "delegated") {
          yield* api.dispatch(send("parent", "Delegate one task."));
          yield* drain;
          const parent = (yield* api.getThreadProjection(threadId)).runs[0]!;
          yield* awaitProviderTurn(threadId, parent.id);
          target = yield* delegate(parent);
          yield* provider.finish(parent.id, "completed").pipe(Effect.orDie);
          yield* awaitRunStatus(threadId, parent.id, "completed", 0);
        } else {
          if (sender === "stopped" || sender === "cut by the same restart") {
            yield* api.dispatch(send("parent", "Ask another thread."));
            yield* drain;
            const working = (yield* api.getThreadProjection(threadId)).runs[0]!;
            yield* awaitProviderTurn(threadId, working.id);
            if (sender === "stopped") {
              yield* api.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("unattended:stop"),
                threadId,
                runId: working.id,
              });
              yield* drain;
              yield* awaitRunStatus(threadId, working.id, "interrupted", 0);
            }
          }
          yield* api.dispatch({
            ...send("unattended", PROMPT),
            threadId: targetId,
            ...(kind === "agent-sent"
              ? {
                  createdBy: "agent",
                  creationSource: "mcp",
                  senderThreadId: sender === "the same thread" ? targetId : threadId,
                }
              : { scheduledTaskId: ScheduledTaskId.make("unattended-schedule") }),
          });
        }
        if (at !== "before handover") {
          const working = yield* drain.pipe(Effect.forkChild);
          if (hold) yield* Deferred.await(entered);
          else {
            const run = (yield* api.getThreadProjection(target)).runs[0]!;
            yield* awaitProviderTurn(target, run.id);
          }
          const left = { archived: "archive", deleted: "delete", settled: "settle" } as const;
          if (sender === "archived" || sender === "deleted" || sender === "settled")
            yield* api.dispatch({
              type: `thread.${left[sender]}`,
              commandId: CommandId.make("unattended:leave"),
              threadId,
            });
          yield* crash(`${filename}.1`);
          yield* Fiber.interrupt(working);
        } else yield* crash(`${filename}.1`);
        return target;
      }).pipe(Effect.provide(host(filename)), Effect.scoped);

      // The wake waits for the parent's checkpoint before it starts.
      const awaitParentWake = Effect.gen(function* () {
        const api = yield* Orchestrator.OrchestratorV2;
        yield* (yield* EventSink.EventSinkV2).stream({ threadId, afterSequence: 0 }).pipe(
          Stream.mapEffect(() => api.getThreadProjection(threadId)),
          Stream.filter(({ runs }) => runs.length > 1 && runs.at(-1)?.status !== "queued"),
          Stream.runHead,
        );
      });
      const recover = Effect.gen(function* () {
        const api = yield* Orchestrator.OrchestratorV2;
        // The order in serverRuntimeStartup.ts runOrderedV2StartupPhases.
        yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService).recover;
        yield* api.recoverDelegatedTasks;
      });
      let last = `${filename}.1`;
      if (at === "before the answer, then before the wake") {
        last = `${filename}.2`;
        yield* Effect.gen(function* () {
          yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService).recover;
          yield* crash(last);
        }).pipe(Effect.provide(host(`${filename}.1`)), Effect.scoped);
      }
      if (at === "before the answer, twice") {
        entered = yield* Deferred.make<void>();
        last = `${filename}.2`;
        yield* Effect.gen(function* () {
          yield* recover;
          const working = yield* drain.pipe(Effect.forkChild);
          // Without the fix the prompt is sent again and held here.
          yield* Effect.raceFirst(Deferred.await(entered), Fiber.join(working));
          if (kind === "delegated" && copies.length === 1) {
            yield* awaitParentWake;
            yield* drain;
          }
          yield* crash(last);
          yield* Fiber.interrupt(working);
        }).pipe(Effect.provide(host(`${filename}.1`)), Effect.scoped);
      }
      hold = false;
      started = [];

      const seen = yield* Effect.gen(function* () {
        const api = yield* Orchestrator.OrchestratorV2;
        yield* recover;
        if (sender === "busy") yield* api.dispatch(send("busy", "Another question."));
        if (sender === "cut by the same restart") {
          // The report comes first, and only its wait lets the sender's own restart run.
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* reportUnattendedPrompt({
            threadId: child,
            runId: (yield* api.getThreadProjection(child)).runs[0]!.id,
            awaitSettled: () => worker.runOnce({ lane: "turns" }).pipe(Effect.orDie, Effect.asVoid),
          });
        }
        // Starts what is due, and lets each run that starts finish.
        const finishAll = Effect.gen(function* () {
          yield* drain;
          for (let run = started.shift(); run !== undefined; run = started.shift()) {
            yield* provider.finish(run.runId, "completed").pipe(Effect.orDie);
            yield* awaitRunStatus(run.to, run.runId, "completed", 0);
            yield* drain;
          }
        });
        yield* finishAll;
        if (kind === "delegated" || sender === "busy" || sender === "cut by the same restart") {
          // The child's end wakes the parent in a second run. A sender with a turn of its own, new or
          // resumed, finishes that first, and the queued wake starts outside the effect worker.
          yield* awaitParentWake;
          yield* finishAll;
        }
        const view = yield* api.getThreadProjection(child);
        const before = copies.length;
        const reports = yield* SqlClient.SqlClient.use(
          (sql) => sql`SELECT thread_id, status, attempt_count FROM orchestration_v2_effect_outbox
            WHERE effect_type = 'unattended-prompt.report'`,
        );
        for (const report of reports)
          assert.equal(report.thread_id, `unattended-prompt:${view.runs[0]!.id}`);
        const told = {
          runs: view.runs.map((run) => run.status),
          notices: view.visibleTurnItems.flatMap(({ item }) =>
            item.type === "system_notice" ? [item.title] : [],
          ),
          errors: view.visibleTurnItems.flatMap(({ item }) =>
            item.type === "error" ? [item.failure.message] : [],
          ),
          keepsPrompt: view.messages.some((message) => message.text === PROMPT),
          wakes: wakes.length,
          copies: before,
          reports: reports.map(({ status, attempt_count }) => ({ status, attempt_count })),
        };
        const cut = view.runs[0]!;
        if (cut.status === "completed" || at === "after the answer")
          return { ...told, resumed: [], copiesAfterResume: before, nextPlanned: undefined };
        // The schedule's next planned run does not wait for anyone.
        if (kind === "scheduled") {
          yield* api.dispatch({
            ...send("planned", "The next planned run."),
            threadId: child,
            scheduledTaskId: ScheduledTaskId.make("unattended-schedule"),
          });
          yield* finishAll;
          const planned = (yield* api.getThreadProjection(child)).runs.at(-1);
          return { ...told, resumed: [], copiesAfterResume: before, nextPlanned: planned?.status };
        }
        // Resume, pressed in two tabs.
        const resumed: Array<string> = [];
        for (const tab of ["one", "two"]) {
          const pressed = yield* api
            .dispatch({
              ...send(`resume-${tab}`, ""),
              threadId: child,
              manualContinuationOfRunId: cut.id,
            })
            .pipe(Effect.result);
          resumed.push(pressed._tag);
        }
        yield* finishAll;
        return { ...told, resumed, copiesAfterResume: copies.length, nextPlanned: undefined };
      }).pipe(Effect.provide(host(last)), Effect.scoped);

      assert.equal(seen.copies, 1, "copies of the prompt the provider got");
      // A restart that cuts the wake's own turn offers it again, as for every child result.
      if (kind === "delegated") {
        assert.equal(seen.wakes, at.endsWith("twice") ? 2 : 1, "times the parent was woken");
        assert.isEmpty(seen.reports, "the parent is not also woken as a sender");
      }
      if (seen.runs[0] === "completed" || at === "after the answer") return;
      // The thread says why the run ended. A schedule's watch records the ended run itself.
      assert.isEmpty(seen.notices);
      assert.lengthOf(seen.errors, 1, "reasons shown in the thread");
      assert.include(seen.errors[0], "It was not sent again.");
      assert.include(
        seen.errors[0],
        "Only a person should press Resume, or copy the prompt from this thread",
      );
      assert.include(seen.errors[0], 'Prompt: "Update the changelog, and check every entry');
      assert.isTrue(seen.keepsPrompt, "the whole prompt is still in the thread");
      for (const wake of wakes) {
        assert.notInclude(wake, LAST_LINE);
        if (kind === "agent-sent") assert.include(wake, "Do not resend it.");
      }
      if (kind === "delegated") assert.include(wakes[0], "It was not sent again.");
      if (kind === "agent-sent")
        assert.equal(seen.wakes, woken ? 1 : 0, "times the sender was woken");
      // A closed sender is a decision, not a failure to try again.
      if (!woken) assert.deepEqual(seen.reports, [{ status: "succeeded", attempt_count: 1 }]);
      if (sender === "busy")
        assert.deepEqual(
          toSender.map((text) => text.includes(WAKE)),
          [false, true],
        );
      if (sender === "cut by the same restart") {
        assert.include(toSender[1], "Continue where you left off.");
        assert.include(toSender[2], WAKE);
      }
      if (kind === "scheduled") assert.equal(seen.nextPlanned, "completed");
      else {
        assert.deepEqual(seen.resumed, ["Success", "Failure"]);
        assert.equal(seen.copiesAfterResume, 2, "copies after someone pressed Resume twice");
      }
    }).pipe(Effect.scoped),
);

/** Hands PROMPT over, cuts it with a crash, and runs `after` on a new host over the copy. */
const cutPrompt = Effect.fn("cutPrompt")(function* (
  kind: (typeof kinds)[number],
  options: {
    /** Runs just before the crash. */
    readonly during?: Effect.Effect<
      void,
      never,
      EventSink.EventSinkV2 | Orchestrator.OrchestratorV2 | SqlClient.SqlClient
    >;
  } = {},
) {
  const filename = yield* temporaryDatabase;
  const got: Array<{ readonly to: ThreadId; readonly text: string; readonly images: number }> = [];
  const started: Array<{ readonly runId: RunId; readonly to: ThreadId }> = [];
  const entered = yield* Deferred.make<void>();
  let hold = true;
  const provider = yield* makeControlledProvider(modelSelection.instanceId, {
    beforeStart: ({ runId, threadId: to, message }) =>
      Effect.suspend(() => {
        if (hold && message.text.endsWith(LAST_LINE))
          return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
        got.push({ to, text: message.text, images: message.attachments.length });
        started.push({ runId, to });
        return Effect.void;
      }),
  });
  const finishAll = Effect.gen(function* () {
    yield* drain;
    for (let run = started.shift(); run !== undefined; run = started.shift()) {
      yield* provider.finish(run.runId, "completed").pipe(Effect.orDie);
      yield* awaitRunStatus(run.to, run.runId, "completed", 0);
      yield* drain;
    }
  });
  const copyTo = (file: string) => SqlClient.SqlClient.use((sql) => sql`VACUUM INTO ${file}`);
  const host = (file: string) => layerHost(file, provider.layer, false);
  let crashes = 1;
  let receiver = targetId;
  yield* Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    yield* createThread;
    yield* api.dispatch({
      ...send("earlier", "Earlier work."),
      threadId: kind === "delegated" ? threadId : targetId,
    });
    if (kind === "delegated") {
      yield* drain;
      const parent = (yield* api.getThreadProjection(threadId)).runs[0]!;
      yield* awaitProviderTurn(threadId, parent.id);
      receiver = yield* delegate(parent);
      yield* provider.finish(parent.id, "completed").pipe(Effect.orDie);
      yield* awaitRunStatus(threadId, parent.id, "completed", 0);
      started.length = 0;
    } else {
      yield* finishAll;
      yield* api.dispatch({
        ...send("unattended", PROMPT, { attachments: [image] }),
        threadId: targetId,
        ...(kind === "agent-sent"
          ? { createdBy: "agent", creationSource: "mcp", senderThreadId: threadId }
          : { scheduledTaskId: ScheduledTaskId.make("unattended-schedule") }),
      });
    }
    const working = yield* drain.pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    if (kind === "delegated") {
      // The delegation command is text only. Exercise a stored child prompt with an image too.
      const prompt = (yield* api.getThreadProjection(receiver)).turnItems.find(
        (item) => item.type === "user_message",
      )!;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            type: "turn-item.updated",
            id: EventId.make("child-image"),
            threadId: receiver,
            occurredAt: yield* DateTime.now,
            payload: { ...prompt, attachments: [image] },
          },
        ],
      });
    }
    yield* options.during ?? Effect.void;
    yield* copyTo(`${filename}.1`);
    yield* Fiber.interrupt(working);
  }).pipe(Effect.provide(host(filename)), Effect.scoped);
  hold = false;
  got.length = 0;
  started.length = 0;
  return {
    got,
    receiver,
    finishAll,
    /** Starts a host on the last copy, as startup does. `crashAfter` leaves another copy. */
    restart: <A, E, R>(use: Effect.Effect<A, E, R>, crashAfter = false) =>
      Effect.gen(function* () {
        yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService).recover;
        yield* (yield* Orchestrator.OrchestratorV2).recoverDelegatedTasks;
        const result = yield* use;
        if (crashAfter) yield* copyTo(`${filename}.${crashes + 1}`);
        return result;
      }).pipe(
        Effect.provide(host(`${filename}.${crashes}`)),
        Effect.scoped,
        Effect.tap(() => Effect.sync(() => void (crashes += 1))),
      ),
  };
});

it.live.each([
  { next: "planned run", kind: "scheduled" },
  { next: "queued message", kind: "agent-sent" },
  { next: "agent-sent message", kind: "agent-sent" },
  { next: "follow-up", kind: "delegated" },
] as const)(
  "keeps the cut prompt out of three later runs and their history: $next",
  ({ next, kind }) =>
    Effect.gen(function* () {
      const { got, receiver, finishAll, restart } = yield* cutPrompt(kind);
      yield* restart(
        Effect.gen(function* () {
          const api = yield* Orchestrator.OrchestratorV2;
          const cut = (yield* api.getThreadProjection(receiver)).runs.at(-1)!;
          const automatic = yield* api
            .dispatch({
              ...send("automatic", ""),
              threadId: receiver,
              ...(kind === "scheduled"
                ? { scheduledTaskId: ScheduledTaskId.make("unattended-schedule") }
                : { createdBy: "agent" as const, creationSource: "mcp" as const }),
              manualContinuationOfRunId: cut.id,
            })
            .pipe(Effect.result);
          assert.equal(automatic._tag, "Failure", "only a person can Resume");
          for (const n of [1, 2, 3]) {
            yield* api.dispatch({
              ...send(`next-${n}`, `Task ${n}.`),
              threadId: receiver,
              ...(next === "planned run"
                ? { scheduledTaskId: ScheduledTaskId.make("unattended-schedule") }
                : next === "queued message"
                  ? { dispatchMode: { type: "queue_after_active" } }
                  : { createdBy: "agent", creationSource: "mcp", senderThreadId: threadId }),
            });
            yield* finishAll;
          }
          const view = yield* api.getThreadProjection(receiver);
          const prompt = view.turnItems.find(
            (item) => item.type === "user_message" && item.text === PROMPT,
          );
          assert.isTrue(
            prompt?.type === "user_message" && prompt.attachments[0]?.id === image.id,
            "the thread keeps the original",
          );
          assert.isTrue(view.messages.find((message) => message.text === PROMPT)?.restartCut);
          const later = got.filter(({ to }) => to === receiver);
          assert.lengthOf(later, 3);
          assert.include(later[0]!.text, 'Prompt: "Update the changelog, and check every entry');
          assert.include(later[0]!.text, "It was not sent again.");
          assert.isTrue(
            got.every(({ images }) => images === 0),
            "no images in later runs or wakes",
          );
          for (const { text } of got) assert.notInclude(text, LAST_LINE);
          if (kind === "delegated") {
            const parent = yield* api.getThreadProjection(threadId);
            const task = parent.turnItems.find((item) => item.type === "subagent")!;
            const evidence = summaryToolText(task)!;
            assert.notInclude(evidence, LAST_LINE);
            assert.include(evidence, "It was not sent again.");
          }
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const service = yield* ContextHandoffService.ContextHandoffServiceV2;
          const last = view.runs.at(-1)!;
          const forkId = ThreadId.make("portable-fork");
          yield* api.dispatch({
            type: "thread.fork",
            commandId: CommandId.make("fork"),
            sourceThreadId: receiver,
            targetThreadId: forkId,
            sourcePoint: { type: "run", runId: last.id },
            createdBy: "user",
            creationSource: "web",
          });
          const fork = (yield* api.getThreadProjection(forkId)).thread;
          const common = {
            targetRunId: last.id,
            transferId: ContextTransferId.make("transfer"),
            fromProviderThreadIds: [],
            toProviderThreadId: last.providerThreadId!,
            fromProviderInstanceId: modelSelection.instanceId,
            toProviderInstanceId: modelSelection.instanceId,
            coveredRunOrdinals: { from: 1, to: last.ordinal },
            createdAt: yield* DateTime.now,
          };
          const { items } = yield* ContextHandoffService.readForkHistoryItems(store, last, fork);
          const legacy = yield* service.prepareLegacyImport({
            ...common,
            threadId: receiver,
            items: view.turnItems,
          });
          assert.notInclude(legacy.summaryText, LAST_LINE);
          const inherited = yield* service.prepareProviderHandoff({
            ...common,
            threadId: forkId,
            strategy: "full_thread_summary",
            items,
          });
          const switched = yield* service.prepareProviderHandoff({
            ...common,
            threadId: receiver,
            strategy: "full_thread_summary",
            items: yield* store.getProviderSwitchHistory(receiver),
          });
          const merged = yield* service.prepareForkDelta({
            ...common,
            sourceThreadId: receiver,
            targetThreadId: threadId,
            deltaItems: view.turnItems,
          });
          const digest = yield* ContextHandoffService.readSideChatDigest(
            store,
            view,
            view.runs.map((run) => run.id),
          );
          for (const history of [
            inherited.history,
            switched.history,
            merged.history,
            merged.summaryText,
            digest,
          ]) {
            const text = JSON.stringify(history);
            assert.notInclude(text, LAST_LINE);
            assert.notInclude(text, image.id);
            assert.include(text, "It was not sent again.");
            assert.include(text, "Update the changelog");
          }
        }).pipe(
          Effect.provide(
            ContextHandoffService.layer.pipe(
              Layer.provide(IdAllocator.layer),
              Layer.provide(SecureRandom.layerWebCrypto),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-unattended-crash-" }),
              ),
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
);

it.live("recovers without resending when another run has an unreadable event", () =>
  Effect.gen(function* () {
    const { got, finishAll, restart } = yield* cutPrompt("agent-sent", {
      during: SqlClient.SqlClient.use(
        (sql) => sql`
        UPDATE orchestration_events SET payload_json = json_set(payload_json, '$.status', 'unknown_status')
        WHERE sequence = (SELECT MIN(sequence) FROM orchestration_events WHERE event_type = 'run.updated' AND stream_id = ${targetId})`,
      ).pipe(Effect.asVoid, Effect.orDie),
    });
    yield* restart(finishAll);
    assert.lengthOf(got, 1);
    assert.include(got[0]!.text, WAKE);
  }).pipe(Effect.scoped),
);

it.live.each(["thread.stop", "run.interrupt"] as const)(
  "drops a wake queued behind a busy sender on %s",
  (type) =>
    Effect.gen(function* () {
      const { got, restart } = yield* cutPrompt("agent-sent");
      yield* restart(
        Effect.gen(function* () {
          const api = yield* Orchestrator.OrchestratorV2;
          yield* api.dispatch(send("busy", "Keep working."));
          yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) =>
            worker.runOnce({ lane: "turns" }),
          );
          const runId = (yield* api.getThreadProjection(threadId)).runs[0]!.id;
          yield* awaitProviderTurn(threadId, runId);
          yield* drain;
          const wake = (yield* api.getThreadProjection(threadId)).runs.at(-1)!;
          assert.equal(wake.status, "queued");
          assert.isTrue(wake.userMessageId.startsWith(UNATTENDED_PROMPT_WAKE_PREFIX));
          yield* api.dispatch({ type, commandId: CommandId.make("stop"), threadId, runId });
          yield* drain;
          assert.equal(
            (yield* api.getThreadProjection(threadId)).runs.find((run) => run.id === wake.id)
              ?.status,
            "cancelled",
          );
          assert.lengthOf(got, 1);
        }),
      );
    }).pipe(Effect.scoped),
);

it.live.each(["settled", "archived", "deleted", "stopped"] as const)(
  "leaves a sender alone that was %s just before the wake arrived",
  (state) =>
    Effect.gen(function* () {
      const { got, finishAll, restart } = yield* cutPrompt("agent-sent");
      yield* restart(
        Effect.gen(function* () {
          const api = yield* Orchestrator.OrchestratorV2;
          const commandId = CommandId.make("unattended:close");
          if (state === "stopped") {
            yield* api.dispatch(send("sender", "Keep working."));
            yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) =>
              worker.runOnce({ lane: "turns" }),
            );
            const { id: runId } = (yield* api.getThreadProjection(threadId)).runs[0]!;
            yield* awaitProviderTurn(threadId, runId);
            yield* api.dispatch({ type: "run.interrupt", commandId, threadId, runId });
          } else {
            const close = { settled: "settle", archived: "archive", deleted: "delete" } as const;
            yield* api.dispatch({ type: `thread.${close[state]}`, commandId, threadId });
          }
          // The wake as the report sends it, with nothing between it and the close.
          const wake = yield* api
            .dispatch({
              ...send("wake", WAKE),
              messageId: MessageId.make(`${UNATTENDED_PROMPT_WAKE_PREFIX}late`),
              createdBy: "agent",
              creationSource: "server",
              dispatchMode: { type: "queue_after_active" },
              notification: { source: { kind: "system" }, outcome: "failed", summary: "Cut" },
            })
            .pipe(Effect.result);
          // Nothing can be written to a deleted thread. The report then finds it gone.
          assert.equal(wake._tag, state === "deleted" ? "Failure" : "Success");
          if (state === "deleted") return;
          const { thread, runs } = yield* api.getThreadProjection(threadId);
          assert.lengthOf(runs, state === "stopped" ? 1 : 0, "the wake started no run");
          if (state === "settled") assert.equal(thread.settledOverride, "settled");
          if (state === "stopped") return;
          yield* finishAll;
        }),
      );
      assert.isFalse(got.some(({ to, text }) => to === threadId && text.includes(WAKE)));
    }).pipe(Effect.scoped),
);

it.live.each(["before the report finished", "before the wake started"] as const)(
  "still wakes the sender once when a second crash comes %s",
  (crash) =>
    Effect.gen(function* () {
      const { got, finishAll, restart } = yield* cutPrompt("agent-sent");
      yield* restart(
        Effect.gen(function* () {
          const lane = "maintenance";
          if (crash === "before the wake started") {
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.runOnce({ lane }).pipe(Effect.repeat({ while: (worked) => worked }));
            const { runs } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
              threadId,
            );
            assert.deepEqual(
              runs.map(({ status }) => status),
              ["starting"],
            );
            return;
          }
          // What a worker that dies while it runs the report leaves behind.
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          yield* outbox.claimNext({ workerId: "dead", lane }).pipe(
            Effect.repeat({
              until: Option.exists(({ request }) => request.type === "unattended-prompt.report"),
            }),
          );
        }),
        true,
      );
      assert.isEmpty(got);
      yield* restart(finishAll);
      assert.lengthOf(
        got.filter(({ to, text }) => to === threadId && text.includes(WAKE)),
        1,
      );
    }).pipe(Effect.scoped),
);

it.live.each([false, true])(
  "does not resend a prompt that an older version's shutdown set back to starting (damaged history: %s)",
  (damaged) =>
    Effect.gen(function* () {
      const { got, finishAll, restart } = yield* cutPrompt("agent-sent", {
        during: Effect.gen(function* () {
          const api = yield* Orchestrator.OrchestratorV2;
          const run = (yield* api.getThreadProjection(targetId)).runs.at(-1)!;
          assert.equal(run.status, "running");
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("older-version:rewind"),
                type: "run.updated",
                threadId: targetId,
                runId: run.id,
                occurredAt: yield* DateTime.now,
                payload: { ...run, status: "starting", startedAt: null },
              },
            ],
          });
          if (damaged)
            yield* SqlClient.SqlClient.use(
              (sql) => sql`
            UPDATE orchestration_events SET payload_json = json_set(payload_json, '$.status', 'unknown_status')
            WHERE event_type = 'run.updated' AND json_extract(payload_json, '$.id') = ${run.id} AND json_extract(payload_json, '$.status') = 'running'`,
            );
        }).pipe(Effect.orDie),
      });
      const cut = yield* restart(
        Effect.gen(function* () {
          yield* finishAll;
          return (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
            targetId,
          )).runs.at(-1);
        }),
      );
      assert.equal(cut?.status, "interrupted");
      assert.isFalse(got.some(({ to }) => to === targetId));
      assert.lengthOf(got, 1, "the sender's wake");
    }).pipe(Effect.scoped),
);

it.live.each(["crash", "shutdown"] as const)(
  "tells each thread once when one %s cuts a typed and an agent-sent prompt",
  (end) =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      const got: Array<{ readonly to: ThreadId; readonly text: string }> = [];
      const entered = {
        [threadId]: yield* Deferred.make<void>(),
        [targetId]: yield* Deferred.make<void>(),
      };
      let hold = true;
      const provider = yield* makeControlledProvider(modelSelection.instanceId, {
        beforeStart: ({ threadId: to, message }) =>
          Effect.suspend(() => {
            got.push({ to, text: message.text });
            return hold
              ? Deferred.succeed(entered[to]!, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void;
          }),
      });
      const recovery = ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      yield* Effect.gen(function* () {
        const api = yield* Orchestrator.OrchestratorV2;
        yield* createThread;
        yield* api.dispatch(send("typed", "Typed by a person."));
        yield* api.dispatch({
          ...send("sent", PROMPT),
          threadId: targetId,
          createdBy: "agent",
          creationSource: "mcp",
          // Its own thread sent it, so no wake starts another turn here.
          senderThreadId: targetId,
        });
        const working = [yield* drain.pipe(Effect.forkChild), yield* drain.pipe(Effect.forkChild)];
        yield* Deferred.await(entered[threadId]!);
        yield* Deferred.await(entered[targetId]!);
        if (end === "shutdown") yield* (yield* recovery).reconcile("shutdown");
        yield* SqlClient.SqlClient.use((sql) => sql`VACUUM INTO ${`${filename}.1`}`);
        yield* Effect.forEach(working, Fiber.interrupt);
      }).pipe(Effect.provide(layerHost(filename, provider.layer, false)), Effect.scoped);
      assert.lengthOf(got, 2);
      hold = false;

      yield* Effect.gen(function* () {
        const api = yield* Orchestrator.OrchestratorV2;
        yield* (yield* recovery).recover;
        yield* api.recoverDelegatedTasks;
        // A second pass over the same records adds nothing.
        yield* (yield* recovery).reconcile("startup");
        yield* api.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("both:release"),
          threadId,
        });
        yield* drain;
        const told = (id: ThreadId) =>
          api.getThreadProjection(id).pipe(
            Effect.map((view) => ({
              runs: view.runs.map((run) => run.status),
              told: view.visibleTurnItems.flatMap(({ item }) =>
                item.type === "system_notice" || item.type === "error"
                  ? [`${item.type}: ${item.title}`]
                  : [],
              ),
            })),
          );
        assert.deepEqual(yield* told(threadId), {
          runs: ["cancelled"],
          told: ["system_notice: Message delivery not confirmed"],
        });
        assert.deepEqual(yield* told(targetId), {
          runs: ["interrupted"],
          told: [`error: ${end === "crash" ? "Server restarted" : "Server shut down"}`],
        });
      }).pipe(Effect.provide(layerHost(`${filename}.1`, provider.layer, false)), Effect.scoped);
      assert.lengthOf(got, 2, "nothing is sent a second time");
    }).pipe(Effect.scoped),
);
