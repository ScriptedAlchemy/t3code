// Review probe: writes a database the way this (main) version does, for #543's upgrade check.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

const threadId = ThreadId.make("upgrade-typed");
const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};
const dir = process.env.UPGRADE_DB_DIR ?? "/tmp/upgrade-db";

it.live.each(["quit", "crash", "quit-before", "crash-before"] as const)("main writes a handed-over typed prompt, then %s", (how) =>
  Effect.gen(function* () {
    const database = SqlitePersistence.layerFromPath(`${dir}/${how}.sqlite`).pipe(
      Layer.provide(NodeServices.layer),
      Layer.orDie,
    );
    const handingOver = yield* Deferred.make<void>();
    const provider = yield* makeControlledProvider(modelSelection.instanceId, {
      beforeStart: () => Deferred.succeed(handingOver, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("upgrade-typed"),
        title: "Upgrade typed",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("first"),
        threadId,
        messageId: MessageId.make("message:first"),
        text: "first",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const before = how.endsWith("-before");
      const delivery = before ? undefined : yield* worker.drain().pipe(Effect.forkChild);
      if (!before) yield* Deferred.await(handingOver);
      if (how.startsWith("quit")) {
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        yield* recovery.prepareForShutdown.pipe(Effect.ensuring(sessions.shutdown));
        yield* recovery.reconcile("shutdown");
      }
      if (delivery) yield* Fiber.interrupt(delivery);
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      console.log(`MAIN-${how}`, JSON.stringify(runs.map((r) => ({ status: r.status, startedAt: r.startedAt, queueHeld: r.queueHeld }))));
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name: "upgrade-typed" }, provider.layer, {
          databaseLayer: database,
          runEffectWorker: false,
        }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
