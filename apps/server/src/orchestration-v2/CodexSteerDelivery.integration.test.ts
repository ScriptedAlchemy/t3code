import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as CodexError from "effect-codex-app-server/errors";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { awaitProviderTurn } from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexAdapter from "./Adapters/CodexAdapter.ts";
import {
  CODEX_DEFAULT_INSTANCE_ID,
  CODEX_DRIVER_KIND,
  CodexAppServerClientFactory,
} from "./Adapters/CodexAdapterSupport.ts";
import {
  codexRpcError,
  makeFakeCodexClient,
  type FakeCodexClientController,
} from "./Adapters/CodexFakeClient.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const projectId = ProjectId.make("codex-steer-project");
const threadId = ThreadId.make("codex-steer-thread");
const modelSelection = { instanceId: CODEX_DEFAULT_INSTANCE_ID, model: "gpt-5.4" };
const STEER = "Also check the tests.";
const codexSettings = Schema.decodeSync(CodexSettings)({});
const NOTICE = "Steer delivery not confirmed";

const layerCodex = (open: CodexAppServerClientFactory["Service"]["open"]) =>
  ProviderAdapterRegistry.layerFromAdaptersEffect(
    CodexAdapter.createCodexAdapter({
      instanceId: CODEX_DEFAULT_INSTANCE_ID,
      displayName: undefined,
      environment: [],
      enabled: true,
      config: codexSettings,
    }).pipe(Effect.map((adapter) => [adapter])),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(CodexAppServerClientFactory, { open }),
        Layer.effect(
          ServerConfig.ServerConfig,
          ProviderReplayHarness.makeReplayServerConfig("codex-steer").pipe(Effect.orDie),
        ),
        ServerSettings.layerTest().pipe(Layer.orDie),
        IdAllocator.layer,
        Layer.succeed(HostProcess.Environment, {
          ...process.env,
          T3_AGENT_COMMANDS_DIR: undefined,
        }),
        PortScanner.layerTest,
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
  );

const send = (
  id: string,
  text: string,
  dispatchMode: Extract<OrchestrationV2Command, { type: "message.dispatch" }>["dispatchMode"],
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
    dispatchMode,
  }) satisfies OrchestrationV2Command;

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const occurredAt = DateTime.formatIso(now);
  const commandId = CommandId.make("codex-steer:project");
  yield* (yield* EventSink.EventSinkV2).commitProjectCommand({
    commandId,
    commandType: "project.create",
    projectId,
    acceptedAt: now,
    event: {
      eventId: EventId.make("codex-steer:project-created"),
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
        title: "Codex steer",
        workspaceRoot: "/fixture/codex-steer",
        defaultModelSelection: null,
        scripts: [],
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    },
  });
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "thread.create",
    commandId: CommandId.make("codex-steer:create"),
    threadId,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: "Codex steer",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
});

/** Waits until the thread's projection matches, checking again after each stored event. */
const awaitThread = (matches: (projection: OrchestrationV2ThreadProjection) => boolean) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const api = yield* Orchestrator.OrchestratorV2;
    yield* sink.stream({ threadId, afterSequence: 0 }).pipe(
      Stream.mapEffect(() => api.getThreadProjection(threadId)),
      Stream.filter(matches),
      Stream.runHead,
    );
  });

const exited = new CodexError.CodexAppServerProcessExitedError({ code: 9 });
const undecodable = CodexError.CodexAppServerRequestError.unexpectedPayload(
  "turn/steer",
  "decode-payload",
  { accepted: true },
);

/**
 * `ends` is how the first turn ends before Codex fails the steer. Null leaves it running. `sent`
 * says whether the steer must go out again as the next run.
 */
const cases = [
  // The failed run and the failed steer request race when Codex exits.
  { name: "exits mid-turn, run failing first", ends: null, fails: "exit", sent: false, notices: 1 },
  {
    name: "exits mid-turn, steer failing first",
    ends: null,
    fails: "request-then-exit",
    sent: false,
    notices: 1,
  },
  {
    name: "ends the turn, then exits later",
    ends: "handled",
    fails: "exit",
    sent: false,
    notices: 1,
  },
  {
    name: "ends the turn and exits at once",
    ends: "reported",
    fails: "exit",
    sent: false,
    notices: 1,
  },
  { name: "is stopped, then exits", ends: "stopped", fails: "exit", sent: false, notices: 1 },
  {
    name: "sends an undecodable success",
    ends: null,
    fails: "undecodable",
    sent: false,
    notices: 1,
  },
  {
    name: "accepts it without recording it before a clean end",
    ends: null,
    fails: "unrecorded",
    version: "0.155.0",
    sent: true,
    notices: 0,
  },
  {
    name: "accepts it without recording it on an unknown major version",
    ends: null,
    fails: "unrecorded",
    version: "1.0.0",
    sent: false,
    notices: 1,
  },
  { name: "refuses it", ends: "handled", fails: "refusal", sent: true, notices: 0 },
] as const;

it.live.each(cases)("agrees with its notice about a steer when Codex $name", (scenario) =>
  Effect.gen(function* () {
    const starts: Array<string> = [];
    const steers: Array<string> = [];
    const started = yield* Queue.unbounded<string>();
    const steered = yield* Deferred.make<void>();
    const fail = yield* Deferred.make<void>();
    const runFailed = yield* Deferred.make<void>();
    let live: { controller: FakeCodexClientController; threadId: string; turnId: string };
    const completeTurn = Effect.suspend(() =>
      live.controller.completeTurn({ ...live, status: "completed" }),
    ).pipe(Effect.orDie);
    const open: CodexAppServerClientFactory["Service"]["open"] = () =>
      makeFakeCodexClient({
        ...(scenario.fails === "unrecorded" ? { userAgent: `T3 Code/${scenario.version}` } : {}),
        onTurnStart: ({ controller, threadId, turnId, prompt }) =>
          Effect.suspend(() => {
            starts.push(prompt);
            live = { controller, threadId, turnId };
            return Queue.offer(started, prompt);
          }),
        onTurnInterrupt: ({ controller, threadId, turnId }) =>
          controller.completeTurn({ threadId, turnId, status: "interrupted" }),
        onRequest: (method, _params, controller, fallback) => {
          if (method !== "turn/steer") return fallback();
          return Effect.gen(function* () {
            steers.push(method);
            if (scenario.ends === "reported") yield* completeTurn;
            yield* Deferred.succeed(steered, undefined);
            if (scenario.ends !== "reported") yield* Deferred.await(fail);
            if (scenario.fails === "unrecorded") return yield* fallback();
            if (scenario.fails === "undecodable") return yield* undecodable;
            if (scenario.fails === "refusal")
              return yield* codexRpcError(method, -32600, "no active turn to steer");
            if (scenario.fails === "request-then-exit") return yield* exited;
            yield* controller.crash(exited);
            if (scenario.ends === null) yield* Deferred.await(runFailed);
            return yield* exited;
          });
        },
      }).pipe(Effect.map(({ client }) => client));

    yield* Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* createThread;
      yield* api.dispatch(send("first", "Start here.", { type: "start_immediately" }));
      yield* awaitThread(({ runs }) => runs.length === 1);
      const runId = (yield* api.getThreadProjection(threadId)).runs[0]!.id;
      yield* Queue.take(started);
      yield* awaitProviderTurn(threadId, runId);
      const steer = send("steer", STEER, { type: "steer_active", targetRunId: runId });
      yield* api.dispatch(steer);
      yield* Deferred.await(steered);

      if (scenario.ends === "handled") {
        yield* completeTurn;
        yield* awaitThread(({ runs }) => runs[0]?.status === "completed");
      }
      if (scenario.ends === "stopped") {
        yield* api.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("codex-steer:stop"),
          threadId,
          runId,
        });
        yield* awaitThread(({ turnItems }) =>
          turnItems.some(
            (item) =>
              item.type === "user_message" &&
              item.messageId === steer.messageId &&
              item.status === "cancelled",
          ),
        );
      }
      yield* Deferred.succeed(fail, undefined);
      if (scenario.ends === null && scenario.fails === "exit") {
        yield* awaitThread(({ runs }) => runs[0]?.status === "failed");
        yield* Deferred.succeed(runFailed, undefined);
      }
      yield* Effect.forEach(
        yield* outbox.listUnsettledSteerEffectIds(threadId, steer.messageId),
        outbox.awaitSettled,
      );
      if (scenario.fails === "undecodable" || scenario.fails === "unrecorded") yield* completeTurn;
      if (scenario.fails === "request-then-exit") yield* live.controller.crash(exited);

      // The next message queues behind anything the host sends again, so its start ends the wait.
      const next = send("next", "Then finish.", { type: "queue_after_active" });
      yield* awaitThread(({ runs }) =>
        runs.some(({ id, status }) => id === runId && status !== "running"),
      );
      if (scenario.sent) {
        yield* Queue.take(started);
        yield* completeTurn;
      }
      yield* api.dispatch(next);
      yield* Queue.take(started);

      const projection = yield* api.getThreadProjection(threadId);
      assert.lengthOf(steers, 1);
      assert.deepEqual(
        starts.map((prompt) => prompt.endsWith(STEER)),
        scenario.sent ? [false, true, false] : [false, false],
      );
      assert.lengthOf(
        projection.visibleTurnItems.filter(
          ({ item }) => item.type === "system_notice" && item.title === NOTICE,
        ),
        scenario.notices,
      );
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name: "codex-steer" }, layerCodex(open), {
          runEffectWorker: true,
          settings: {
            providerInstances: {
              [CODEX_DEFAULT_INSTANCE_ID]: { driver: CODEX_DRIVER_KIND, enabled: true },
            },
          },
        }),
      ),
      Effect.scoped,
    );
  }).pipe(Effect.scoped),
);
