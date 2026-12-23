// Review probe: main writes a running turn with an unsent or handed-over steer, then quits or crashes.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { CommandId, MessageId, type ModelSelection, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

const threadId = ThreadId.make("steer-upgrade");
const modelSelection: ModelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const dir = process.env.UPGRADE_DB_DIR ?? "/tmp/upgrade-db";

it.live.each(["steer-quit", "steer-crash", "steer-quit-handover", "steer-crash-handover"] as const)("main: %s", (how) =>
  Effect.gen(function* () {
    const database = SqlitePersistence.layerFromPath(`${dir}/${how}.sqlite`).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
    const handover = how.endsWith("handover");
    const handingOver = yield* Deferred.make<void>();
    const provider = yield* makeControlledProvider(modelSelection.instanceId, {
      leavesSteersUnread: true,
      onSteer: () => (handover ? Deferred.succeed(handingOver, undefined).pipe(Effect.andThen(Effect.never)) : Effect.void),
    } as never);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* orchestrator.dispatch({ type: "thread.create", commandId: CommandId.make("create"), threadId, projectId: ProjectId.make("steer-upgrade"), title: "Steer upgrade", modelSelection, runtimeMode: "full-access", interactionMode: "default", branch: null, worktreePath: null, createdBy: "user", creationSource: "web" });
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter((event) => event.type === "provider-turn.updated" && event.payload.status === "running"),
        Stream.take(1), Stream.runDrain, Effect.forkChild({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({ type: "message.dispatch", commandId: CommandId.make("first"), threadId, messageId: MessageId.make("message:first"), text: "first", attachments: [], dispatchMode: { type: "start_immediately" }, createdBy: "user", creationSource: "web" });
      yield* worker.drain();
      yield* Fiber.join(running);
      const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* orchestrator.dispatch({ type: "message.dispatch", commandId: CommandId.make("steer"), threadId, messageId: MessageId.make("message:steer"), text: "steer", attachments: [], dispatchMode: { type: "steer_active", targetRunId: active.id }, createdBy: "user", creationSource: "web" });
      const delivery = handover ? yield* worker.drain().pipe(Effect.forkChild) : undefined;
      if (handover) yield* Deferred.await(handingOver);
      if (how.includes("quit")) {
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        yield* recovery.prepareForShutdown.pipe(Effect.ensuring(sessions.shutdown));
        yield* recovery.reconcile("shutdown");
      }
      if (delivery) yield* Fiber.interrupt(delivery);
      const p = yield* orchestrator.getThreadProjection(threadId);
      const item = p.turnItems.find((i) => i.type === "user_message" && i.messageId === "message:steer");
      console.log(`MAIN-${how}`, JSON.stringify({ runs: p.runs.map((r) => r.status), steer: item?.status }));
    }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name: "steer-upgrade" }, provider.layer, { databaseLayer: database, runEffectWorker: false })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
