#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
  type PluginCommandInput,
} from "@t3tools/contracts";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import {
  transactionDomain,
  transactionIdentity,
} from "@t3tools/plugin-thread-context/transaction-metadata";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";

import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import { featurePluginSmokeSelection } from "../../../scripts/feature-plugin-smoke-selection.ts";
import { readFeatureTransactionSmokeEvidence } from "../../../scripts/lib/featureTransactionSmokeEvidence.ts";
import { makeThread } from "../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../src/orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ContextCoordinator from "../src/plugins/ContextCoordinator.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as FeatureHostLayers from "../src/plugins/FeatureHostLayers.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import * as PeekabooAccess from "../src/plugins/PeekabooAccess.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as FeatureProviders from "../src/textGeneration/FeatureProviders.ts";
import * as TextGenerators from "../src/textGeneration/TextGenerators.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";

class DomainProofError extends Schema.TaggedError<
  DomainProofError,
  { readonly brand: unique symbol }
>()("DomainProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

const assert = <A>(stage: string, check: () => A) =>
  Effect.try({
    try: check,
    catch: (cause) => new DomainProofError({ stage, cause }),
  });

const environmentId = EnvironmentId.make("domain-proof-environment");
const projectId = ProjectId.make("domain-proof-project");
const threadId = ThreadId.make("domain-proof-thread");
const companionId = ThreadId.make("domain-proof-companion");
const scope = { environmentId, projectId, threadId };
const identity = {
  pluginId: transactionIdentity.pluginId,
  domainId: transactionDomain.localId,
  scope,
};
const principal = {
  sessionId: "domain-proof-session",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");

const seed = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make("domain-proof-create-project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("domain-proof-project-created"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: DateTime.formatIso(now),
      type: "project.created",
      payload: {
        projectId,
        title: "Transaction proof",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
  yield* sink.write({
    events: [threadId, companionId].map((id) => ({
      id: EventId.make(`created-${id}`),
      type: "thread.created" as const,
      threadId: id,
      occurredAt: now,
      payload: makeThread(id, now, {
        projectId,
        title: "Transaction proof",
        runtimeMode: "approval-required",
      }),
    })),
  });
});

const request = (id: string, generation: string | null): PluginCommandInput => ({
  ...identity,
  ...transactionIdentity,
  generation,
  commandName: "record",
  commandVersion: "1",
  commandId: CommandId.make(id),
  requestId: `request-${id}`,
  input: {},
});

function runtimeLayer(filename: string, selection: FeaturePluginSelection) {
  const host = EffectWorker.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        EffectOutbox.layer,
        ContextCoordinator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectExecutorV2)({}),
        FeatureHostLayers.layerTasks.pipe(
          Layer.provideMerge(RuntimeLayer.layerEventSink),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(FeatureProviders.FeatureProviders)({}),
              Layer.mock(TextGenerators.TextGenerators)({}),
              ServerSettings.layerTest(),
            ),
          ),
        ),
      ),
    ),
    Layer.provideMerge(FeatureHostLayers.layerProjects),
    Layer.provideMerge(FeatureHostLayers.layerEvents),
    Layer.provide(PeekabooAccess.layerTest(undefined)),
  );
  return FeatureRuntime.layerFromSelection(selection).pipe(
    Layer.provideMerge(host),
    Layer.provideMerge(
      Layer.mergeAll(FeatureStateStore.layer, ProjectStore.layer, ProjectionStore.layer),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(ServerConfig.layerTest("/fixture", { prefix: "transaction-proof-" })),
    Layer.provide(VcsProcess.layer),
    Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
    Layer.provide(NodeCrypto.layer),
  );
}

const checkTransaction = Effect.gen(function* () {
  const artifact = yield* acquireThreadContextArtifacts(0);
  const selection = featurePluginSmokeSelection(artifact.entry, { transaction: true });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "transaction-" });
  const filename = path.join(directory, "statev2.sqlite");
  const enabled = () => Layer.fresh(runtimeLayer(filename, selection));

  const interrupted = yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const domain = yield* DomainCommit.DomainCommit;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const tasks = yield* TaskRegistry.TaskRegistry;
    const generation = yield* assert("activate both releases", () => {
      NodeAssert.deepEqual(
        runtime.catalog.map((entry) => entry.available),
        [true, true],
      );
      const transaction = runtime.catalog.find((entry) => entry.pluginId === identity.pluginId);
      NodeAssert.ok(transaction?.generation);
      return transaction.generation;
    });
    yield* seed;
    const read = yield* runtime.invoke(
      {
        ...transactionIdentity,
        generation,
        operationId: "context",
        operationVersion: "1",
        requestId: "transaction-read",
        scope,
        input: {},
      },
      principal,
    );
    const first = request("first", generation);
    const accepted = yield* domain.execute(first, principal);
    const retry = yield* domain.execute({ ...first, requestId: "confirm-first" }, principal);
    const conflict = yield* Effect.result(
      domain.execute({ ...first, input: { targetThreadId: companionId } }, principal),
    );
    const stolen = yield* Effect.result(
      domain.execute(first, { ...principal, sessionId: "other" }),
    );
    const forbidden = yield* Effect.result(
      domain.execute(first, { ...principal, scopes: [AuthOrchestrationReadScope] }),
    );
    const queued = yield* outbox.listByCommandId(first.commandId);
    yield* assert("command and receipt", () => {
      NodeAssert.deepEqual(read.value, { threadTitle: "Transaction proof" });
      NodeAssert.deepEqual(accepted.value, { count: 1 });
      NodeAssert.equal(accepted.replayed, false);
      NodeAssert.deepEqual(retry, { ...accepted, requestId: "confirm-first", replayed: true });
      NodeAssert.equal(Result.isFailure(conflict) && conflict.failure.code, "command-conflict");
      NodeAssert.equal(Result.isFailure(stolen) && stolen.failure.code, "command-conflict");
      NodeAssert.equal(Result.isFailure(forbidden) && forbidden.failure.code, "forbidden");
      NodeAssert.deepEqual(
        queued.map((row) => row.status),
        ["pending"],
      );
    });
    const worked = yield* worker.runOnce();
    yield* assert("first-attempt settlement", () => {
      NodeAssert.equal(worked, true);
      const proof = readFeatureTransactionSmokeEvidence(
        filename,
        identity.pluginId,
        identity.domainId,
      );
      NodeAssert.equal(proof.aggregate.thread_id, threadId);
    });
    yield* Console.log(
      "Both releases loaded. One command and task produced two notices, receipts and events at revision 2 on attempt 1.",
    );

    const second = yield* domain.execute(request("second", generation), principal);
    const third = { ...request("third", generation), input: { targetThreadId: companionId } };
    yield* domain.execute(third, principal);
    const cancelled = yield* outbox.listByCommandId(second.commandId);
    const snapshot = yield* domain.snapshot(identity);
    const claim = yield* outbox.claimNext({
      workerId: "lost-worker",
      pluginTasks: tasks.available(),
    });
    return yield* assert("superseded and interrupted work", () => {
      NodeAssert.deepEqual(
        cancelled.map((row) => row.status),
        ["cancelled"],
      );
      NodeAssert.deepEqual(snapshot.relations, [
        { localId: "companion", targetThreadId: companionId },
      ]);
      NodeAssert.ok(Option.isSome(claim));
      NodeAssert.equal(claim.value.commandId, third.commandId);
      NodeAssert.equal(claim.value.attemptCount, 1);
      return { id: claim.value.id, command: third };
    });
  }).pipe(Effect.provide(enabled()), Effect.scoped);

  yield* Effect.gen(function* () {
    const domain = yield* DomainCommit.DomainCommit;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* outbox.reconcileAfterProcessLoss;
    const replay = yield* domain.execute(
      { ...interrupted.command, generation: null, requestId: "confirm-third" },
      principal,
    );
    const missing = yield* Effect.result(domain.execute(request("missing", null), principal));
    const worked = yield* worker.runOnce();
    const row = yield* outbox.get(interrupted.id);
    yield* assert("reopen without plugin", () => {
      NodeAssert.equal(replay.replayed, true);
      NodeAssert.deepEqual(replay.value, { count: 3 });
      NodeAssert.equal(Result.isFailure(missing) && missing.failure.code, "unavailable");
      NodeAssert.equal(worked, false);
      NodeAssert.ok(Option.isSome(row));
      NodeAssert.equal(row.value.status, "pending");
      NodeAssert.equal(row.value.attemptCount, 1);
    });
  }).pipe(Effect.provide(runtimeLayer(filename, { format: 1, plugins: [] })), Effect.scoped);

  yield* Effect.gen(function* () {
    const domain = yield* DomainCommit.DomainCommit;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worked = yield* worker.runOnce();
    const row = yield* outbox.get(interrupted.id);
    const snapshot = yield* domain.snapshot(identity);
    const journal = yield* domain.readCommitted(identity);
    yield* assert("restored task", () => {
      NodeAssert.equal(worked, true);
      NodeAssert.ok(Option.isSome(row));
      NodeAssert.equal(row.value.status, "succeeded");
      NodeAssert.equal(row.value.attemptCount, 2);
      NodeAssert.deepEqual(snapshot.state, { count: 3, completed: 2 });
      NodeAssert.equal(snapshot.revision, 5);
      NodeAssert.equal(journal.length, 5);
      NodeAssert.deepEqual(journal.at(-1)?.event.payload, {
        count: 3,
        phase: "completed",
        taskId: interrupted.id,
      });
    });
  }).pipe(Effect.provide(enabled()), Effect.scoped);
  yield* Console.log(
    "The receipt replayed without plugin code. Restoring the release resumed the interrupted task once.",
  );
});

if (import.meta.main) {
  const command = Command.make("check-feature-transaction-runtime", {}, () => checkTransaction);
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
