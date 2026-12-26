#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { FEATURE_COMPANION_MANIFEST } from "@t3tools/plugin-api/feature-installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readFeatureInstallation } from "@t3tools/plugin-api/installation";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import { packFeaturePlugin } from "../../../scripts/pack-feature-plugin.ts";
import * as Digest from "effect/crypto/Digest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import * as FeaturePluginInstaller from "../src/plugins/FeaturePluginInstaller.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import {
  IndexState,
  indexDomain,
  indexIdentity,
  indexHelper,
} from "@t3tools/plugin-thread-context/index-metadata";
import * as Console from "effect/Console";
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

import * as ServerConfig from "../src/config.ts";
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
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";

class DomainProofError extends Schema.TaggedError<
  DomainProofError,
  { readonly brand: unique symbol }
>()("DomainProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

const assert = <A>(stage: string, check: () => A) =>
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

const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const install = Effect.fn("IndexProof.install")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const dist = yield* path.fromFileUrl(
    new URL("../../../examples/plugin-thread-context/dist/", import.meta.url),
  );
  const source = path.join(dist, "index-companion");
  const manifest = yield* fs.readFile(path.join(source, FEATURE_COMPANION_MANIFEST));
  const pin = yield* digest.digestHex(Digest.sha256, manifest);
  const service = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
    Effect.provide(FeaturePluginInstaller.layer(directory)),
  );
  const selection = path.join(directory, "context.json");
  const release = threadContextRelease("http://127.0.0.1:1/mf-manifest.json");
  yield* fs.writeFileString(
    selection,
    yield* encodeSelection({
      format: 1,
      plugins: [{ enabled: true, release }],
    }),
  );
  const context = path.join(directory, "context");
  yield* service.install(
    context,
    yield* packFeaturePlugin(selection, path.join(dist, "federation"), context),
  );
  yield* service.enable(source, pin);
  return { service, source, pin };
});

const runtimeLayer = (directory: string, indexOnly = false) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const installation = yield* readFeatureInstallation(directory);
      if (!installation)
        return yield* new DomainProofError({ stage: "installation", cause: "missing" });
      const selection = installation.selection;
      const layerConfig = Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, stateDir: directory })),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "index-runtime-config-" })),
      );
      const runtime = FeatureRuntime.layer.pipe(
        Layer.provide(layerConfig),
        Layer.provide(
          Layer.succeed(FeatureRuntime.InstalledFeatures, {
            ...installation,
            selection: indexOnly
              ? {
                  ...selection,
                  plugins: selection.plugins.filter(
                    ({ release }) => release.pluginId === indexIdentity.pluginId,
                  ),
                }
              : selection,
          }),
        ),
        Layer.provide(Layer.succeed(HostProcess.Environment, {})),
      );
      const stores = Layer.mergeAll(
        DomainStore.layer,
        OrchestrationEventStore.layer,
        EffectOutbox.layer,
        CommandReceiptStore.layer,
        EventStore.layer,
        ProjectStore.layer,
        ProjectionStore.layer,
        ThreadViewers.layer,
        TurnItemPositionStore.layer,
      ).pipe(
        Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"))),
      );
      const host = DomainCommit.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            EventSink.layerFromStoresWithDomains.pipe(Layer.provideMerge(stores)),
            DomainRegistry.layer,
            TaskRegistry.layer,
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(environmentId),
            }),
          ),
        ),
      );
      const worker = EffectWorker.layerWithTasksAndOptions({ workerId: "index-proof-worker" }).pipe(
        Layer.provide(
          Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
            execute: Effect.fn("IndexProof.unexpectedEffect")((effect) =>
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
      return Layer.merge(runtime, worker).pipe(Layer.provideMerge(host));
    }),
  );

const open = Effect.gen(function* () {
  const runtime = yield* FeatureRuntime.FeatureRuntime;
  const domain = yield* DomainCommit.DomainCommit;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const generation = yield* assert("combined activation", () => {
    NodeAssert.equal(runtime.catalog.length, 2);
    NodeAssert.ok(
      runtime.catalog.find(({ pluginId }) => pluginId === "t3/thread-context")?.available,
    );
    const index = runtime.catalog.find(({ pluginId }) => pluginId === indexIdentity.pluginId);
    NodeAssert.ok(index?.available && index.generation);
    return index.generation;
  });
  const command = (name: "start" | "cancel", id: string) =>
    domain.execute(
      {
        ...identity,
        ...indexIdentity,
        generation,
        commandName: name,
        commandVersion: "1",
        requestId: id,
        commandId: CommandId.make(id),
        input: {},
      },
      principal,
    );
  const observe = (cursor?: string) =>
    runtime
      .subscribe(
        {
          ...indexIdentity,
          generation,
          scope,
          subscriptionId: "progress",
          subscriptionVersion: "1",
          requestId: "index-watch",
          ...(cursor && { cursor }),
        },
        principal,
      )
      .pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.map((frames) => frames[0]),
      );
  const snapshot = domain.snapshot(identity).pipe(Effect.map((value) => decodeState(value.state)));
  return { generation, command, observe, snapshot, worker, domain };
});

const check = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-index-proof-" }),
  );
  const { service, source, pin } = yield* install(directory);
  const { cursor, generation } = yield* Effect.gen(function* () {
    const { generation, command, observe, snapshot, worker } = yield* open;
    yield* seed;
    yield* command("start", "index-start");
    const frame = yield* observe();
    const cursor = yield* assert("initial snapshot", () => {
      NodeAssert.equal(frame?.type, "snapshot");
      NodeAssert.equal(decodeState(frame.snapshot.state).completed, 0);
      return frame.cursor;
    });
    yield* worker.runOnce();
    const state = yield* snapshot;
    yield* assert("disconnected observer", () => {
      NodeAssert.equal(state.completed, 1);
      NodeAssert.equal(state.symbols, 2);
    });
    return { cursor, generation };
  }).pipe(Effect.provide(runtimeLayer(directory)), Effect.scoped);
  const parked = Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const worked = yield* worker.runOnce();
    yield* assert("parked without verified helper", () => {
      NodeAssert.ok(
        !runtime.catalog.find(({ pluginId }) => pluginId === indexIdentity.pluginId)?.available,
      );
      NodeAssert.equal(worked, false);
    });
  }).pipe(Effect.provide(runtimeLayer(directory, true)), Effect.scoped);
  yield* service.disable(indexIdentity.pluginId);
  yield* parked;
  yield* service.enable(source, pin);
  const file = yield* helperFile(directory);
  const bytes = yield* fs.readFile(file);
  yield* fs.remove(file);
  yield* parked.pipe(
    Effect.ensuring(fs.writeFile(file, bytes, { flag: "wx", mode: 0o444 }).pipe(Effect.orDie)),
  );
  const runner = yield* ProcessRunner.ProcessRunner;
  const invocation = yield* resolveSelfInvocation();
  const recovered = yield* runner.run({
    command: invocation.command,
    args: selfInvocationArgs(invocation, [
      "recover",
      "--directory",
      directory,
      "--cursor",
      cursor,
      "--previous-generation",
      generation,
    ]),
    timeout: "60 seconds",
    maxOutputBytes: 65_536,
  });
  yield* assert("fresh process", () => {
    NodeAssert.equal(recovered.code, 0, recovered.stderr || recovered.stdout);
    NodeAssert.match(recovered.stdout, /Fresh-process index recovery passed/);
  });
  yield* Console.log(
    "Combined index and context activation passed. The detached task resumed in a fresh process, and Cancel, Stop, integrity failure and retry passed.",
  );
});

const helperFile = Effect.fn("IndexProof.helperFile")(function* (directory: string) {
  const path = yield* Path.Path;
  const root = (yield* readFeatureInstallation(directory))?.resourceRoots.get(
    indexIdentity.pluginId,
  );
  if (!root) return yield* new DomainProofError({ stage: "resource root", cause: "missing" });
  return path.join(
    root,
    featureResourceDirectory(indexIdentity.pluginId, indexIdentity.releaseId),
    indexHelper.path,
  );
});

const recover = Effect.fn("IndexProof.recover")(
  function* (options: { directory: string; cursor: string; previousGeneration: string }) {
    const { generation, command, observe, snapshot, worker, domain } = yield* open;
    const frame = yield* observe(options.cursor);
    const receipt = yield* command("start", "index-start");
    yield* assert("resume", () => {
      NodeAssert.notEqual(generation, options.previousGeneration);
      NodeAssert.equal(frame?.type, "resume");
      NodeAssert.equal(decodeState(frame.snapshot.state).completed, 1);
      NodeAssert.equal(frame.events.length, 1);
      NodeAssert.equal(receipt.replayed, true);
    });
    yield* worker.drain(2);
    const complete = yield* snapshot;
    const events = yield* domain.readCommitted(identity);
    yield* assert("completed task", () => {
      NodeAssert.deepEqual(complete, {
        epoch: 1,
        status: "completed",
        completed: 3,
        total: 3,
        symbols: 7,
      });
      NodeAssert.equal(events.length, 4);
    });

    yield* command("start", "index-restart");
    yield* worker.runOnce();
    const before = yield* snapshot;
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.commitCommand({
      commandId: CommandId.make("index-kernel-stop"),
      threadId,
      commandType: "thread.stop",
      acceptedAt: now,
      events: [],
      effects: [],
    });
    const after = yield* snapshot;
    const ranAfterStop = yield* worker.runOnce();
    yield* assert("kernel Stop", () => {
      NodeAssert.equal(before.completed, 1);
      NodeAssert.deepEqual(after, before);
      NodeAssert.equal(ranAfterStop, false);
    });
    yield* command("start", "index-again");
    yield* worker.runOnce();
    yield* command("cancel", "index-cancel");
    const cancelled = yield* snapshot;
    const ranAfterCancel = yield* worker.runOnce();
    yield* assert("feature Cancel", () => {
      NodeAssert.equal(cancelled.status, "cancelled");
      NodeAssert.equal(cancelled.completed, 1);
      NodeAssert.equal(ranAfterCancel, false);
    });

    yield* command("start", "index-failure");
    const fs = yield* FileSystem.FileSystem;
    const file = yield* helperFile(options.directory);
    const bytes = yield* fs.readFile(file);
    yield* fs.chmod(file, 0o600);
    yield* fs.writeFileString(file, "throw Error()");
    yield* worker
      .runOnce()
      .pipe(
        Effect.ensuring(
          fs.writeFile(file, bytes).pipe(Effect.andThen(fs.chmod(file, 0o444)), Effect.orDie),
        ),
      );
    const failed = yield* snapshot;
    const retried = yield* worker.runOnce();
    yield* assert("committed helper failure", () => {
      NodeAssert.equal(failed.status, "failed");
      NodeAssert.equal(failed.failureCode, "integrity");
      NodeAssert.equal(retried, false);
    });
    yield* command("start", "index-retry");
    yield* worker.drain(3);
    const recovered = yield* snapshot;
    yield* assert("retry", () => {
      NodeAssert.equal(recovered.status, "completed");
      NodeAssert.equal(recovered.symbols, 7);
      NodeAssert.equal(recovered.failureCode, undefined);
    });
    yield* Console.log("Fresh-process index recovery passed.");
  },
  (effect, options) => effect.pipe(Effect.provide(runtimeLayer(options.directory))),
);

const recoveryCommand = Command.make(
  "recover",
  {
    directory: Flag.String("directory"),
    cursor: Flag.String("cursor"),
    previousGeneration: Flag.String("previous-generation"),
  },
  recover,
);
const command = Command.make("check-feature-index-runtime", {}, () => check).pipe(
  Command.withSubcommands([recoveryCommand]),
);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Effect.provide([NodeCrypto.layer, SecureRandom.layerWebCrypto, FetchHttpClient.layer]),
    NodeRuntime.runMain,
  );
}
