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
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import { FeatureTaskContext } from "@t3tools/plugin-api/feature-domain";
import {
  FeatureResources as PublicFeatureResources,
  featureResourceDirectory,
} from "@t3tools/plugin-api/feature-resources";
import * as FeatureResources from "../src/plugins/FeatureResources.ts";
import * as FeatureSubscriptions from "../src/plugins/FeatureSubscriptions.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import { FeatureInvocation } from "@t3tools/plugin-api/feature-server";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import {
  IndexState,
  indexDomain,
  indexIdentity,
  indexHelper,
  indexRelease,
} from "@t3tools/plugin-index-progress/metadata";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { acquireIndexArtifacts } from "../../../packages/plugin-index-progress/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";

class DomainProofError extends Schema.TaggedError<
  DomainProofError,
  { readonly brand: unique symbol }
>()("DomainProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

const assert = (stage: string, check: () => void) =>
  Effect.try({
    try: check,
    catch: (cause) => new DomainProofError({ stage, cause }),
  });

const environmentId = EnvironmentId.make("index-proof-environment");
const projectId = ProjectId.make("index-proof-project");
const threadId = ThreadId.make("index-proof-thread");
const scope = { environmentId, projectId, threadId };
const identity = {
  pluginId: indexIdentity.pluginId,
  domainId: indexDomain.localId,
  scope,
};
const principal = {
  sessionId: "index-proof-session",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
const decodeState = Schema.decodeUnknownSync(IndexState);

function thread(id: ThreadId): OrchestrationV2AppThread {
  return {
    id,
    projectId,
    title: "Index proof",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
}

const seed = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make("index-proof-create-project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("index-proof-project-created"),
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
        title: "Index proof",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
  yield* sink.write({
    events: [threadId].map((id) => ({
      id: EventId.make(`created-${id}`),
      type: "thread.created" as const,
      threadId: id,
      occurredAt: now,
      payload: thread(id),
    })),
  });
});

function runtimeLayer(
  filename: string,
  root: string,
  release: FeaturePluginRelease | undefined,
  loader: FeatureRuntime.FeatureRemoteLoader,
) {
  const database = SqlitePersistence.layerFromPath(filename);
  const stores = Layer.mergeAll(
    DomainStore.layer,
    FeatureStateStore.layer,
    EffectOutbox.layer,
    CommandReceiptStore.layer,
    EventStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ThreadViewers.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provideMerge(database));
  const infrastructure = Layer.mergeAll(
    stores,
    EventSink.layerFromStoresWithDomains.pipe(Layer.provide(stores)),
    DomainRegistry.layer,
    TaskRegistry.layer,
    FeatureSubscriptions.layer.pipe(Layer.provide(stores)),
    FeatureResources.layerFromRoot(root).pipe(
      Layer.provide(ProcessRunner.layer),
      Layer.provide(NodeCrypto.layerDigest),
    ),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  const features = FeatureRuntime.layerFromSelectionWithDomains(
    {
      format: 1,
      plugins: release === undefined ? [] : [{ enabled: true, release }],
    },
    loader,
  ).pipe(Layer.provideMerge(infrastructure), Layer.provide(SecureRandom.layerWebCrypto));
  return EffectWorker.layerWithTasksAndOptions({ workerId: "index-proof-worker" }).pipe(
    Layer.provideMerge(DomainCommit.layer.pipe(Layer.provideMerge(features))),
    Layer.provide(
      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
        execute: Effect.fn("EffectWorker.OrchestrationEffectExecutorV2.execute")((effect) =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId: effect.id,
              effectType: effect.request.type,
              cause: "Unexpected built-in work.",
            }),
          ),
        ),
      }),
    ),
  );
}

type RemoteModule = typeof import("../../../packages/plugin-index-progress/src/server.ts");

export const checkFeatureIndexRuntime = Effect.gen(function* () {
  const artifact = yield* acquireIndexArtifacts(0);
  const release = indexRelease(artifact.entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-index-proof-" });
  const filename = path.join(directory, "statev2.sqlite");
  const stagedRoot = yield* path.fromFileUrl(
    new URL("../../../packages/plugin-index-progress/dist/resources/", import.meta.url),
  );
  const root = path.join(directory, "resources");
  yield* fs.copy(stagedRoot, root);
  let remote: RemoteModule | undefined;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selected) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: selected.pluginId,
        releaseId: selected.releaseId,
        artifact: selected.artifacts.node,
      },
      featureNodeShares,
    );
    remote = loaded as RemoteModule;
    return loaded;
  };
  let cursor = "";
  let previousGeneration = "";
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const domain = yield* DomainCommit.DomainCommit;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* assert("identity", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.equal(remote?.runtimeIdentity.FeatureResources, PublicFeatureResources);
      NodeAssert.equal(remote?.runtimeIdentity.FeatureTaskContext, FeatureTaskContext);
      NodeAssert.equal(remote?.runtimeIdentity.FeatureInvocation, FeatureInvocation);
      NodeAssert.equal(remote?.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(remote?.runtimeIdentity.contextService, Context.Service);
    });
    const generation = runtime.catalog[0]!.generation!;
    previousGeneration = generation;
    yield* seed;
    yield* domain.execute(
      {
        ...identity,
        ...indexIdentity,
        generation,
        commandName: "start",
        commandVersion: "1",
        commandId: CommandId.make("index-start"),
        requestId: "index-start",
        input: {},
      },
      principal,
    );
    const frames = yield* runtime
      .subscribe(
        {
          ...indexIdentity,
          generation,
          scope,
          subscriptionId: "progress",
          subscriptionVersion: "1",
          requestId: "index-watch",
        },
        principal,
      )
      .pipe(Stream.take(1), Stream.runCollect);
    const first = frames[0];
    yield* assert("snapshot", () => {
      NodeAssert.equal(first?.type, "snapshot");
      if (first?.type === "snapshot")
        NodeAssert.equal(decodeState(first.snapshot.state).completed, 0);
    });
    if (first?.type === "snapshot") cursor = first.cursor;
    yield* worker.runOnce();
    const snapshot = yield* domain.snapshot(identity);
    yield* assert("disconnected-observer", () => {
      NodeAssert.equal(decodeState(snapshot.state).completed, 1);
      NodeAssert.equal(decodeState(snapshot.state).symbols, 2);
    });
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, root, release, loader))),
    Effect.scoped,
  );

  yield* Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const domain = yield* DomainCommit.DomainCommit;
    const worked = yield* worker.runOnce();
    const snapshot = yield* domain.snapshot(identity);
    yield* assert("absent-code", () => {
      NodeAssert.equal(worked, false);
      NodeAssert.equal(decodeState(snapshot.state).completed, 1);
    });
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, root, undefined, loader))),
    Effect.scoped,
  );

  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const domain = yield* DomainCommit.DomainCommit;
    const worked = yield* worker.runOnce();
    const snapshot = yield* domain.snapshot(identity);
    yield* assert("missing-helper", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, false);
      NodeAssert.equal(worked, false);
      NodeAssert.equal(decodeState(snapshot.state).completed, 1);
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(runtimeLayer(filename, path.join(directory, "missing-helpers"), release, loader)),
    ),
    Effect.scoped,
  );

  // A new OS process must load its own remote/runtime cache and reopen the persisted
  // SQLite state. Rebuilding Effect layers in this process would not prove that boundary.
  const runner = yield* ProcessRunner.ProcessRunner;
  const invocation = yield* resolveSelfInvocation();
  const recovered = yield* runner.run({
    command: invocation.command,
    args: selfInvocationArgs(invocation, [
      "recover",
      "--database",
      filename,
      "--resource-root",
      root,
      "--artifact-entry",
      artifact.entry,
      "--cursor",
      cursor,
      "--previous-generation",
      previousGeneration,
    ]),
    timeout: "60 seconds",
    maxOutputBytes: 65_536,
  });
  yield* assert("fresh-process-recovery", () => {
    NodeAssert.equal(recovered.code, 0, recovered.stderr || recovered.stdout);
    NodeAssert.match(recovered.stdout, /Fresh-process index recovery passed/);
  });
  yield* Console.log(
    "Independent index artifact: exact host capabilities, verified helper, durable progress, absent-code and missing-helper parking, fresh-process cursor and task recovery, explicit cancellation and committed helper failure/recovery passed.",
  );
});

const checkRecoveredIndexRuntime = Effect.fn("checkFeatureIndexRuntime.recover")(function* ({
  filename,
  root,
  entry,
  cursor,
  previousGeneration,
}: {
  readonly filename: string;
  readonly root: string;
  readonly entry: string;
  readonly cursor: string;
  readonly previousGeneration: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const release = indexRelease(entry);
  let remote: RemoteModule | undefined;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selected) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: selected.pluginId,
        releaseId: selected.releaseId,
        artifact: selected.artifacts.node,
      },
      featureNodeShares,
    );
    remote = loaded as RemoteModule;
    return loaded;
  };
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const domain = yield* DomainCommit.DomainCommit;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const generation = runtime.catalog[0]!.generation!;
    yield* assert("fresh-process-identity", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.notEqual(generation, previousGeneration);
      NodeAssert.equal(remote?.runtimeIdentity.FeatureResources, PublicFeatureResources);
      NodeAssert.equal(remote?.runtimeIdentity.FeatureTaskContext, FeatureTaskContext);
      NodeAssert.equal(remote?.runtimeIdentity.FeatureInvocation, FeatureInvocation);
      NodeAssert.equal(remote?.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(remote?.runtimeIdentity.contextService, Context.Service);
    });
    const resumed = yield* runtime
      .subscribe(
        {
          ...indexIdentity,
          generation,
          scope,
          subscriptionId: "progress",
          subscriptionVersion: "1",
          requestId: "index-resume",
          cursor,
        },
        principal,
      )
      .pipe(Stream.take(1), Stream.runCollect);
    yield* assert("cursor-recovery", () => {
      NodeAssert.equal(resumed[0]?.type, "resume");
      if (resumed[0]?.type === "resume") {
        NodeAssert.equal(decodeState(resumed[0].snapshot.state).completed, 1);
        NodeAssert.equal(resumed[0].events.length, 1);
      }
    });
    for (let chunk = 0; chunk < 2; chunk += 1) yield* worker.runOnce();
    const complete = yield* domain.snapshot(identity);
    const events = yield* domain.readCommitted(identity);
    yield* assert("durable-progress", () => {
      NodeAssert.deepStrictEqual(complete.state, {
        epoch: 1,
        status: "completed",
        completed: 3,
        total: 3,
        symbols: 7,
      });
      NodeAssert.equal(events.length, 4);
    });
    yield* domain.execute(
      {
        ...identity,
        ...indexIdentity,
        generation,
        commandName: "start",
        commandVersion: "1",
        commandId: CommandId.make("index-restart"),
        requestId: "index-restart",
        input: {},
      },
      principal,
    );
    yield* domain.execute(
      {
        ...identity,
        ...indexIdentity,
        generation,
        commandName: "cancel",
        commandVersion: "1",
        commandId: CommandId.make("index-cancel"),
        requestId: "index-cancel",
        input: {},
      },
      principal,
    );
    const worked = yield* worker.runOnce();
    const stopped = yield* domain.snapshot(identity);
    yield* assert("explicit-cancellation", () => {
      NodeAssert.equal(worked, false);
      NodeAssert.equal(decodeState(stopped.state).status, "cancelled");
    });
    yield* domain.execute(
      {
        ...identity,
        ...indexIdentity,
        generation,
        commandName: "start",
        commandVersion: "1",
        commandId: CommandId.make("index-helper-failure"),
        requestId: "index-helper-failure",
        input: {},
      },
      principal,
    );
    const helperPath = path.join(
      root,
      featureResourceDirectory(indexIdentity.pluginId, indexIdentity.releaseId),
      indexHelper.path,
    );
    const verifiedBytes = yield* fs.readFile(helperPath);
    yield* fs.writeFileString(helperPath, "// changed after activation admission");
    yield* worker
      .runOnce()
      .pipe(Effect.ensuring(fs.writeFile(helperPath, verifiedBytes).pipe(Effect.orDie)));
    const failed = yield* domain.snapshot(identity);
    const failedEvents = yield* domain.readCommitted(identity);
    const retried = yield* worker.runOnce();
    yield* assert("committed-helper-failure", () => {
      NodeAssert.equal(decodeState(failed.state).status, "failed");
      NodeAssert.equal(decodeState(failed.state).failureCode, "integrity");
      NodeAssert.equal(decodeState(failedEvents.at(-1)?.event.payload).status, "failed");
      NodeAssert.equal(retried, false);
    });
    yield* domain.execute(
      {
        ...identity,
        ...indexIdentity,
        generation,
        commandName: "start",
        commandVersion: "1",
        commandId: CommandId.make("index-recover-failure"),
        requestId: "index-recover-failure",
        input: {},
      },
      principal,
    );
    const restarted = yield* domain.snapshot(identity);
    yield* assert("clear-helper-failure", () => {
      NodeAssert.equal(decodeState(restarted.state).status, "running");
      NodeAssert.equal(decodeState(restarted.state).failureCode, undefined);
    });
    yield* worker.runOnce();
    const recovered = yield* domain.snapshot(identity);
    yield* assert("helper-recovery", () => {
      NodeAssert.equal(decodeState(recovered.state).completed, 1);
      NodeAssert.equal(decodeState(recovered.state).symbols, 2);
      NodeAssert.equal(decodeState(recovered.state).failureCode, undefined);
    });
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, root, release, loader))),
    Effect.scoped,
  );
  yield* Console.log("Fresh-process index recovery passed.");
});

const recoveryCommand = Command.make(
  "recover",
  {
    filename: Flag.String("database"),
    root: Flag.String("resource-root"),
    entry: Flag.String("artifact-entry"),
    cursor: Flag.String("cursor"),
    previousGeneration: Flag.String("previous-generation"),
  },
  checkRecoveredIndexRuntime,
);
const command = Command.make(
  "check-feature-index-runtime",
  {},
  () => checkFeatureIndexRuntime,
).pipe(Command.withSubcommands([recoveryCommand]));
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    NodeRuntime.runMain,
  );
}
