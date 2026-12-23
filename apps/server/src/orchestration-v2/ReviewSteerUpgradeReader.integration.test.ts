// Review probe: #543's first start on a database where main left a steer behind.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";

const threadId = ThreadId.make("steer-upgrade");
const dir = process.env.UPGRADE_DB_DIR ?? "/tmp/upgrade-db";

it.live.each(["steer-quit", "steer-crash", "steer-quit-handover", "steer-crash-handover"] as const)("#543 first start: %s", (how) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tmp = yield* fs.makeTempDirectoryScoped();
    yield* fs.copyFile(`${dir}/${how}.sqlite`, `${tmp}/state.sqlite`);
    const database = SqlitePersistence.layerFromPath(`${tmp}/state.sqlite`).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
    const started: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
    const steers: Array<unknown> = [];
    const provider = yield* makeControlledProvider(ProviderInstanceId.make("codex"), {
      beforeStart: (input) => Effect.sync(() => void started.push(input)),
      onSteer: (input) => Effect.sync(() => void steers.push(input)),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      yield* recovery.recover;
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      const p = yield* orchestrator.getThreadProjection(threadId);
      const item = p.turnItems.find((i) => i.type === "user_message" && i.messageId === "message:steer");
      console.log(`READ-${how}`, JSON.stringify({
        steerItem: item?.status,
        steerRuns: p.runs.filter((r) => r.userMessageId === "message:steer").map((r) => `${r.status}${r.queueHeld ? "+held" : ""}`),
        steerStarts: started.filter((i) => i.message.messageId === "message:steer").length,
        steersSent: steers.length,
        notices: p.turnItems.filter((i) => i.type === "system_notice").map((i) => (i.type === "system_notice" ? i.title : "")),
      }));
    }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name: "steer-upgrade" }, provider.layer, { databaseLayer: database, runEffectWorker: false })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
