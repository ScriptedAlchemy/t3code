// Review probe: first start of this version on a database main 0ce5dcafcc wrote.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { CommandId, MessageId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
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

const threadId = ThreadId.make("upgrade-typed");
const dir = process.env.UPGRADE_DB_DIR ?? "/tmp/upgrade-db";

it.live.each(["quit", "crash", "quit-before", "crash-before", "starting", "crash-badevent", "crash-next"] as const)("first start after main %s", (how) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tmp = yield* fs.makeTempDirectoryScoped();
    yield* fs.copyFile(`${dir}/${how === "crash-next" ? "crash" : how}.sqlite`, `${tmp}/state.sqlite`);
    const database = SqlitePersistence.layerFromPath(`${tmp}/state.sqlite`).pipe(
      Layer.provide(NodeServices.layer),
      Layer.orDie,
    );
    const started: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
    const provider = yield* makeControlledProvider(ProviderInstanceId.make("codex"), {
      beforeStart: (input) => Effect.sync(() => void started.push(input)),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      yield* recovery.recover;
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      const notices = after.turnItems.filter((i) => i.type === "system_notice").map((i) => i.type === "system_notice" ? i.title : "");
      const runs = after.runs.map((r) => ({ status: r.status, queueHeld: r.queueHeld }));
      yield* orchestrator.dispatch({ type: "queue.resume", commandId: CommandId.make("resume"), threadId });
      yield* worker.drain();
      const sends = started.filter((i) => i.message.messageId === "message:first").length;
      if (how === "crash-next") {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("second"),
          threadId,
          messageId: MessageId.make("message:second"),
          text: "second",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const next = started.find((i) => i.message.messageId === "message:second");
        const raw = JSON.stringify(next ?? null);
        console.log("NEXT-INPUT", JSON.stringify({ found: next !== undefined, containsCutPrompt: /"first"|\\bfirst\\b/.test(raw.replace(/message:first/g, "")), containsReason: /not confirm|Message delivery/.test(raw), keys: next ? Object.keys(next) : [] }));
        console.log("NEXT-RAW", raw.slice(0, 3000));
      }
      console.log(`READ-${how}`, JSON.stringify({ runs, notices, sendsAfterResume: sends }));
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
