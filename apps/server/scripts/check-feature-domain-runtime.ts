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
  PluginCommandResult,
  PluginOperationResult,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type PluginCommandInput,
} from "@t3tools/contracts";
import { FeatureTaskContext } from "@t3tools/plugin-api/feature-domain";
import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import * as FeatureProjectStorageStore from "../src/plugins/FeatureProjectStorageStore.ts";
import { FeatureInvocation } from "@t3tools/plugin-api/feature-server";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  transactionDomain,
  transactionIdentity,
  transactionRelease,
  transactionNotesRead,
  transactionProjectRead,
} from "@t3tools/plugin-thread-context/transaction-metadata";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- This proof calls only the checked toolkit registered by McpHttpServer below.
import * as McpServer from "effect/ai/McpServer";
import * as Command from "effect/cli/Command";

import { acquireTransactionArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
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
const decodeCommandResult = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginCommandResult));
const decodeNotesResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      requestId: PluginOperationResult.fields.requestId,
      value: transactionNotesRead.output,
    }),
  ),
);

const environmentId = EnvironmentId.make("domain-proof-environment");
const projectId = ProjectId.make("domain-proof-project");
const threadId = ThreadId.make("domain-proof-thread");
const companionId = ThreadId.make("domain-proof-companion");
const mcpThreadId = ThreadId.make("domain-proof-mcp");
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

function thread(id: ThreadId): OrchestrationV2AppThread {
  return {
    id,
    projectId,
    title: "Transaction proof",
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
    events: [threadId, companionId, mcpThreadId].map((id) => ({
      id: EventId.make(`created-${id}`),
      type: "thread.created" as const,
      threadId: id,
      occurredAt: now,
      payload: thread(id),
    })),
  });
});

const request = (id: string, generation: string): PluginCommandInput => ({
  ...identity,
  ...transactionIdentity,
  generation,
  commandName: "record",
  commandVersion: "1",
  commandId: CommandId.make(id),
  requestId: `request-${id}`,
  input: { targetThreadId: companionId },
});

function runtimeLayer(
  filename: string,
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
    FeatureProjectStorageStore.layer.pipe(Layer.provide(stores)),
    EventSink.layerFromStoresWithDomains.pipe(Layer.provide(stores)),
    DomainRegistry.layer,
    TaskRegistry.layer,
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
  const commands = DomainCommit.layer.pipe(Layer.provideMerge(features));
  return EffectWorker.layerWithTasksAndOptions({ workerId: "domain-proof-worker" }).pipe(
    Layer.provideMerge(commands),
    Layer.provide(
      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
        execute: Effect.fn("DomainProof.builtInEffect")((effect) =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId: effect.id,
              effectType: effect.request.type,
              cause: "The transaction proof must not enqueue built-in provider work.",
            }),
          ),
        ),
      }),
    ),
  );
}

type RemoteModule =
  typeof import("../../../packages/plugin-thread-context/src/transactionServer.ts");

const checkFeatureDomainRuntime = Effect.gen(function* () {
  const artifact = yield* acquireTransactionArtifacts(0);
  const release = transactionRelease(artifact.entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-domain-proof-" });
  const filename = path.join(directory, "statev2.sqlite");
  let remote: RemoteModule | undefined;
  let loads = 0;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selected) => {
    loads += 1;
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
  const getRemote = () =>
    Effect.fromNullishOr(remote).pipe(
      Effect.mapError((cause) => new DomainProofError({ stage: "artifact", cause })),
    );

  let queuedTaskId = "";
  const first = "domain-proof-first";
  const second = "domain-proof-second";
  const third = "domain-proof-third";

  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const domain = yield* DomainCommit.DomainCommit;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const tasks = yield* TaskRegistry.TaskRegistry;
    const module = yield* getRemote();
    const selected = runtime.catalog[0];
    yield* assert("identity", () => {
      NodeAssert.equal(selected?.available, true);
      NodeAssert.equal(module.runtimeIdentity.FeatureInvocation, FeatureInvocation);
      NodeAssert.equal(module.runtimeIdentity.FeatureTaskContext, FeatureTaskContext);
      NodeAssert.equal(module.runtimeIdentity.FeatureProjectStorage, FeatureProjectStorage);
      NodeAssert.equal(
        module.runtimeIdentity.FeatureProjectStorageWriter,
        FeatureProjectStorageWriter,
      );
      NodeAssert.equal(module.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(module.runtimeIdentity.contextService, Context.Service);
    });
    const generation = selected!.generation!;
    yield* seed;
    const read = yield* runtime.invoke(
      {
        ...transactionIdentity,
        generation,
        operationId: "context",
        operationVersion: "1",
        requestId: "domain-read",
        scope,
        input: {},
      },
      principal,
    );
    yield* assert("read", () =>
      NodeAssert.deepStrictEqual(read.value, { threadTitle: "Transaction proof" }),
    );
    const before = module.runtimeIdentity.counts().decisions;
    const accepted = yield* domain.execute(request(first, generation), principal);
    const duplicate = yield* domain.execute(
      { ...request(first, generation), requestId: "replayed-first" },
      principal,
    );
    const next = yield* domain.execute(request(second, generation), principal);
    const snapshot = yield* domain.snapshot(identity);
    const observations = yield* domain.readCommitted(identity);
    const oldTask = (yield* outbox.listByCommandId(CommandId.make(first)))[0];
    const claimed = yield* outbox.claimNext({
      workerId: "lost-proof-process",
      pluginTasks: tasks.available(),
    });
    yield* assert("atomic-command", () => {
      NodeAssert.deepStrictEqual(accepted.value, { count: 1 });
      NodeAssert.equal(duplicate.replayed, true);
      NodeAssert.deepStrictEqual(next.value, { count: 2 });
      NodeAssert.equal(module.runtimeIdentity.counts().decisions, before + 2);
      NodeAssert.deepStrictEqual(snapshot.state, { count: 2, completed: 0 });
      NodeAssert.deepStrictEqual(snapshot.relations, [
        { localId: "companion", targetThreadId: companionId },
      ]);
      NodeAssert.equal(observations.length, 2);
      NodeAssert.equal(oldTask?.status, "cancelled");
      NodeAssert.equal(Option.isSome(claimed), true);
      if (Option.isSome(claimed)) {
        NodeAssert.equal(claimed.value.request.type, "plugin.task");
        NodeAssert.equal(claimed.value.attemptCount, 1);
      }
    });
    if (Option.isSome(claimed)) queuedTaskId = claimed.value.id;
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader))), Effect.scoped);
  yield* Console.log(
    "Emitted transaction fixture: actual host capabilities; publication, relation, cancellation, receipt and task committed.",
  );

  const loadsBeforeAbsence = loads;
  yield* Effect.gen(function* () {
    const domain = yield* DomainCommit.DomainCommit;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* outbox.reconcileAfterProcessLoss;
    const before = yield* outbox.get(queuedTaskId);
    const replay = yield* domain.execute(request(second, "absent-generation"), principal);
    const unavailable = yield* Effect.result(
      domain.execute(request("new-without-code", "absent-generation"), principal),
    );
    const worked = yield* worker.runOnce();
    const after = yield* outbox.get(queuedTaskId);
    const observations = yield* domain.readCommitted(identity);
    const snapshot = yield* domain.snapshot(identity);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const persisted = yield* projections.getThreadRecords(threadId, ["turnItems"]);
    yield* assert("absent-replay", () => {
      NodeAssert.equal(loads, loadsBeforeAbsence);
      NodeAssert.equal(replay.replayed, true);
      NodeAssert.deepStrictEqual(replay.value, { count: 2 });
      NodeAssert.equal(Result.isFailure(unavailable) && unavailable.failure.code, "unavailable");
      NodeAssert.equal(worked, false);
      NodeAssert.deepStrictEqual(after, before);
      NodeAssert.equal(Option.isSome(after) && after.value.status, "pending");
      NodeAssert.equal(Option.isSome(after) && after.value.attemptCount, 1);
      NodeAssert.equal(observations.length, 2);
      NodeAssert.deepStrictEqual(snapshot.state, { count: 2, completed: 0 });
      NodeAssert.equal(
        persisted.turnItems.filter(
          (item) => item.type === "system_notice" && item.title === transactionIdentity.pluginId,
        ).length,
        2,
      );
    });
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, undefined, loader))), Effect.scoped);
  yield* Console.log(
    "Emitted transaction fixture: reopened without code; receipts/outcomes retained and unavailable work not claimed.",
  );

  let stoppedTaskId = "";
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const domain = yield* DomainCommit.DomainCommit;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const module = yield* getRemote();
    const before = module.runtimeIdentity.counts().executions;
    const worked = yield* worker.runOnce();
    const complete = yield* outbox.get(queuedTaskId);
    const snapshot = yield* domain.snapshot(identity);
    const observations = yield* domain.readCommitted(identity);
    yield* assert("task-completion", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.equal(worked, true);
      NodeAssert.equal(module.runtimeIdentity.counts().executions, before + 1);
      NodeAssert.equal(Option.isSome(complete) && complete.value.status, "succeeded");
      NodeAssert.equal(Option.isSome(complete) && complete.value.attemptCount, 2);
      NodeAssert.deepStrictEqual(snapshot.state, { count: 2, completed: 1 });
      NodeAssert.equal(observations.length, 3);
      NodeAssert.deepStrictEqual(observations[2]?.event.payload, {
        count: 2,
        phase: "completed",
        taskId: queuedTaskId,
      });
    });
    const shared = yield* runtime.invoke(
      {
        ...transactionIdentity,
        generation: runtime.catalog[0]!.generation!,
        operationId: transactionProjectRead.localId,
        operationVersion: transactionProjectRead.version,
        requestId: "project-records-from-companion",
        scope: { ...scope, threadId: companionId },
        input: {},
      },
      principal,
    );
    yield* assert("project-collection", () => {
      NodeAssert.deepStrictEqual(shared.value, {
        revision: 1,
        complete: true,
        records: [{ key: queuedTaskId, schemaVersion: 1, value: { count: 2, threadId } }],
      });
    });
    const accepted = yield* domain.execute(
      request(third, runtime.catalog[0]!.generation!),
      principal,
    );
    const nextTask = (yield* outbox.listByCommandId(accepted.commandId))[0];
    yield* assert("next-task", () => NodeAssert.equal(nextTask?.status, "pending"));
    stoppedTaskId = nextTask!.id;
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader))), Effect.scoped);

  const loadsBeforeStop = loads;
  yield* Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const domain = yield* DomainCommit.DomainCommit;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* sink.commitCommand({
      commandId: CommandId.make("domain-proof-stop"),
      threadId,
      commandType: "thread.stop",
      acceptedAt: now,
      events: [],
      effects: [],
    });
    const stopped = yield* outbox.get(stoppedTaskId);
    const snapshot = yield* domain.snapshot(identity);
    const worked = yield* worker.runOnce();
    yield* assert("kernel-stop", () => {
      NodeAssert.equal(loads, loadsBeforeStop);
      NodeAssert.equal(Option.isSome(stopped) && stopped.value.status, "cancelled");
      NodeAssert.deepStrictEqual(snapshot.state, { count: 3, completed: 1 });
      NodeAssert.deepStrictEqual(snapshot.relations, []);
      NodeAssert.equal(worked, false);
    });
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, undefined, loader))), Effect.scoped);
  yield* Console.log(
    "Emitted transaction fixture: restored task committed with its lease; kernel Stop cancelled work without plugin code.",
  );
  for (const replayed of [false, true]) {
    yield* Effect.gen(function* () {
      const runtime = yield* FeatureRuntime.FeatureRuntime;
      const commits = yield* DomainCommit.DomainCommit;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const tool = runtime.tools.find((tool) => tool.declaration.localId === "remember")!;
      const readTool = runtime.tools.find((tool) => tool.declaration.localId === "read-notes")!;
      const mcp = yield* Layer.build(
        McpHttpServer.layerFeatureToolkit.pipe(
          McpHttpServer.withFeatureRuntime,
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(SecureRandom.layerWebCrypto),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => projections.getThreadShell(id).pipe(Effect.orDie),
            }),
          ),
        ),
      );
      const server = Context.get(mcp, McpServer.McpServer);
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "domain-proof", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "domain-proof", version: "1" },
        },
        getClient: Effect.die("This proof does not request client work"),
      });
      const call = (
        access: "read-only" | "approval-required",
        name: string,
        args: Readonly<Record<string, unknown>>,
      ) =>
        server
          .callTool({
            name,
            arguments: args,
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              environmentId,
              capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
              issuedAt: 0,
              requestNamespace: "domain-proof-mcp",
              thread: undefined,
              client: { sessionId: "domain-proof-agent", label: "Domain proof", access },
            }),
          );
      const readNotes = () =>
        call("read-only", readTool.name, { threadId: companionId, input: {} }).pipe(
          Effect.flatMap((response) =>
            decodeNotesResult(response.content.find((item) => item.type === "text")?.text),
          ),
          Effect.map((response) => response.value),
        );
      const before = yield* readNotes();
      const args = {
        threadId: mcpThreadId,
        commandId: "remember-one-note",
        expectedRevision: 0,
        input: { note: "Use project conventions.", projectRevision: 0 },
      };
      const denied = yield* call("read-only", tool.name, args);
      const accepted = yield* call("approval-required", tool.name, args);
      const content = accepted.content.find((item) => item.type === "text");
      const result = yield* decodeCommandResult(content?.text);
      const stale = yield* call("approval-required", tool.name, {
        ...args,
        commandId: "remember-stale-note",
        expectedRevision: 1,
        input: { note: "A stale write must not replace the note.", projectRevision: 0 },
      });
      const shared = yield* readNotes();
      const snapshot = yield* commits.snapshot({
        ...identity,
        scope: { ...scope, threadId: mcpThreadId },
      });
      yield* assert("mcp-command", () => {
        NodeAssert.equal(denied.isError, true);
        NodeAssert.equal(stale.isError, true);
        NodeAssert.notEqual(accepted.isError, true);
        NodeAssert.equal(before.revision, replayed ? 1 : 0);
        if (!replayed) NodeAssert.equal(before.record, null);
        NodeAssert.deepStrictEqual(shared, {
          revision: 1,
          record: {
            key: "current",
            schemaVersion: 1,
            value: { note: "Use project conventions.", actor: "domain-proof-agent" },
          },
        });
        NodeAssert.equal(result.replayed, replayed);
        NodeAssert.equal(result.commandId, "remember-one-note");
        NodeAssert.equal(result.revision, 1);
        NodeAssert.deepStrictEqual(result.value, {
          note: "Use project conventions.",
          actor: "domain-proof-agent",
        });
        NodeAssert.deepStrictEqual(snapshot.state, {
          count: 0,
          completed: 0,
          note: "Use project conventions.",
          recordedBy: "domain-proof-agent",
        });
        NodeAssert.equal(snapshot.revision, 1);
      });
    }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader))), Effect.scoped);
  }
  yield* Console.log(
    "Emitted transaction fixture: authorized MCP command atomically saved a shared project note; cross-thread reads, stale-write refusal and replay survived host restart.",
  );
});

const command = Command.make(
  "check-feature-domain-runtime",
  {},
  () => checkFeatureDomainRuntime,
).pipe(
  Command.withDescription(
    "Verify emitted transactional feature commands, durable tasks and absent-code recovery.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
