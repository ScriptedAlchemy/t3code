#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ThreadPolicyBinding,
  type ThreadPolicyRebindRequest,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import {
  threadPolicyDeclaration,
  threadPolicyIdentity,
  threadPolicyRelease,
} from "@t3tools/plugin-thread-context/thread-policy-metadata";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import { acquireThreadPolicyArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import * as ThreadPolicyRegistry from "../src/plugins/ThreadPolicyRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";

class ThreadPolicyProofError extends Schema.TaggedError<
  ThreadPolicyProofError,
  { readonly brand: unique symbol }
>()("ThreadPolicyProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new ThreadPolicyProofError({ stage, cause }) });

const environmentId = EnvironmentId.make("thread-policy-proof-environment");
const projectId = ProjectId.make("thread-policy-proof-project");
const threadId = ThreadId.make("thread-policy-proof-thread");
const ordinaryId = ThreadId.make("thread-policy-proof-ordinary");
const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
const selected: ThreadPolicyBinding = {
  kind: {
    pluginId: threadPolicyIdentity.pluginId,
    localId: threadPolicyDeclaration.localId,
    contractVersion: threadPolicyDeclaration.contractVersion,
  },
  configVersion: 1,
  config: { label: "Reviewed" },
  revision: 2,
};
const initial: ThreadPolicyBinding = { ...selected, config: { label: "Review" }, revision: 1 };
const policyRequest: ThreadPolicyRebindRequest = {
  scope: { environmentId, projectId, threadId },
  commandId: CommandId.make("thread-policy-proof:rebind"),
  expectedBindingRevision: 1,
  selection: selected,
};

function thread(id: ThreadId, policyBinding?: ThreadPolicyBinding): OrchestrationV2AppThread {
  return {
    id,
    projectId,
    title: "Thread policy proof",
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
    ...(policyBinding === undefined ? {} : { policyBinding }),
  };
}

function runtimeLayer(
  filename: string,
  release: FeaturePluginRelease,
  loader: FeatureRuntime.FeatureRemoteLoader,
) {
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
  ).pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(filename)));
  const infrastructure = Layer.mergeAll(
    stores,
    EventSink.layerFromStoresWithDomains.pipe(Layer.provide(stores)),
    DomainRegistry.layer,
    TaskRegistry.layer,
    ThreadPolicyRegistry.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  return FeatureRuntime.layerFromSelectionWithDomains(
    { format: 1, plugins: [{ enabled: true, release }] },
    loader,
  ).pipe(Layer.provideMerge(infrastructure), Layer.provide(SecureRandom.layerWebCrypto));
}

const create = Effect.fn("ThreadPolicyProof.create")(function* (
  id: ThreadId,
  pin: ThreadPolicyRegistry.ThreadPolicyPin,
  explicit: boolean,
) {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.commitCommand({
    commandId: CommandId.make(`${id}:create`),
    threadId: id,
    commandType: "thread.create",
    acceptedAt: now,
    threadPolicyPins: [{ threadId: id, pin }],
    effects: [],
    events: [
      {
        id: EventId.make(`${id}:created`),
        type: "thread.created",
        threadId: id,
        occurredAt: now,
        payload: thread(id, explicit ? pin.binding : undefined),
      },
    ],
  });
});

const createProject = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make("thread-policy-proof:create-project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("thread-policy-proof:project-created"),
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
        title: "Thread policy proof",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
});

const checkThreadPolicyRuntime = Effect.gen(function* () {
  const artifact = yield* acquireThreadPolicyArtifacts(0);
  const release = threadPolicyRelease(artifact.entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-policy-proof-" });
  const filename = path.join(directory, "statev2.sqlite");
  let remote: typeof import("@t3tools/plugin-thread-context/thread-policy-server") | undefined;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selectedRelease) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: selectedRelease.pluginId,
        releaseId: selectedRelease.releaseId,
        artifact: selectedRelease.artifacts.node,
      },
      featureNodeShares,
    );
    remote = loaded as typeof import("@t3tools/plugin-thread-context/thread-policy-server");
    return loaded;
  };

  const retired = yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const policies = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    yield* assert("public-sharing-and-activation", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.deepStrictEqual(runtime.catalog[0]?.threadKinds, [threadPolicyDeclaration]);
      NodeAssert.equal(
        remote?.runtimeIdentity.FeatureThreadKindDeclaration,
        FeatureThreadKindDeclaration,
      );
      NodeAssert.equal(remote?.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(remote?.runtimeIdentity.schemaStruct, Schema.Struct);
    });
    const first = yield* policies.resolve(initial);
    const builtin = yield* policies.resolve(BUILTIN_CHAT_POLICY_BINDING);
    yield* createProject;
    yield* create(threadId, first, true);
    yield* create(ordinaryId, builtin, false);
    const next = yield* policies.resolve(selected);
    const bindingEvent: OrchestrationV2DomainEvent = {
      id: EventId.make("thread-policy-proof:rebound"),
      type: "thread.policy-bound",
      threadId,
      occurredAt: now,
      payload: { previousBinding: initial, binding: next.binding },
    };
    const command = {
      commandId: policyRequest.commandId,
      policyRequest,
      threadId,
      commandType: "thread.policy.rebind",
      acceptedAt: now,
      threadPolicyPins: [{ threadId, pin: next }],
      effects: [],
      events: [bindingEvent],
    };
    const committed = yield* sink.commitCommand(command);
    const replayed = yield* sink.commitCommand(command);
    const stale = yield* Effect.result(
      sink.commitCommand({
        ...command,
        commandId: CommandId.make("thread-policy-proof:stale"),
        policyRequest: { ...policyRequest, commandId: CommandId.make("thread-policy-proof:stale") },
        events: [{ ...bindingEvent, id: EventId.make("thread-policy-proof:stale-event") }],
      }),
    );
    const incompatible = yield* Effect.result(policies.resolve({ ...selected, configVersion: 2 }));
    const invalid = yield* Effect.result(policies.resolve({ ...selected, config: { label: 12 } }));
    const stored = yield* projection.getThread(threadId);
    const ordinary = yield* projection.getThread(ordinaryId);
    const history = yield* projection.getThreadPolicyHistory(threadId);
    const historyRows = yield* sql<{ readonly binding_json: string }>`
      SELECT binding_json FROM orchestration_v2_thread_policy_history
      WHERE thread_id = ${threadId} ORDER BY revision DESC
    `;
    yield* assert("durable-selection-and-cas", () => {
      NodeAssert.equal(committed.committed, true);
      NodeAssert.equal(replayed.committed, false);
      NodeAssert.equal(Result.isFailure(stale), true);
      NodeAssert.equal(
        Result.isFailure(incompatible) && incompatible.failure.reason,
        "incompatible",
      );
      NodeAssert.equal(Result.isFailure(invalid) && invalid.failure.reason, "invalid-config");
      NodeAssert.deepStrictEqual(stored.policyBinding, selected);
      NodeAssert.deepStrictEqual(ordinary.policyBinding, BUILTIN_CHAT_POLICY_BINDING);
      NodeAssert.deepStrictEqual(
        history.history.entries.map((entry) => entry.binding),
        [selected, initial],
      );
      NodeAssert.deepStrictEqual(
        historyRows.map((entry) => JSON.parse(entry.binding_json)),
        [selected, initial],
      );
      NodeAssert.deepStrictEqual(Object.keys(stored.policyBinding ?? {}).sort(), [
        "config",
        "configVersion",
        "kind",
        "revision",
      ]);
    });
    return next;
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader))), Effect.scoped);

  yield* assert("closed-generation", () => NodeAssert.equal(retired.isCurrent(), false));
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const policies = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const stored = yield* projection.getThread(threadId);
    const unavailable = yield* Effect.result(policies.resolve(selected));
    const ordinary = yield* policies.resolve(BUILTIN_CHAT_POLICY_BINDING);
    const history = yield* projection.getThreadPolicyHistory(threadId);
    yield* assert("missing-code-retains-binding-and-history", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, false);
      NodeAssert.deepStrictEqual(runtime.catalog[0]?.threadKinds, [threadPolicyDeclaration]);
      NodeAssert.equal(Result.isFailure(unavailable) && unavailable.failure.reason, "unavailable");
      NodeAssert.deepStrictEqual(stored.policyBinding, selected);
      NodeAssert.deepStrictEqual(
        history.history.entries.map((entry) => entry.binding),
        [selected, initial],
      );
      NodeAssert.deepStrictEqual(ordinary.binding, BUILTIN_CHAT_POLICY_BINDING);
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(filename, release, async () => {
          throw new Error("The proof intentionally makes the selected artifact unavailable.");
        }),
      ),
    ),
    Effect.scoped,
  );

  yield* Effect.gen(function* () {
    const policies = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const restored = yield* policies.resolve(selected);
    const history = yield* projection.getThreadPolicyHistory(threadId);
    const retiredCommit = yield* Effect.result(
      sink.commitCommand({
        commandId: CommandId.make("thread-policy-proof:retired-generation"),
        threadId,
        commandType: "thread.policy.rebind",
        acceptedAt: now,
        threadPolicyPins: [{ threadId, pin: retired }],
        effects: [],
        events: [
          {
            id: EventId.make("thread-policy-proof:retired-event"),
            type: "thread.policy-bound",
            threadId,
            occurredAt: now,
            payload: { previousBinding: selected, binding: { ...selected, revision: 3 } },
          },
        ],
      }),
    );
    const current = yield* projection.getThread(threadId);
    const after = yield* projection.getThreadPolicyHistory(threadId);
    yield* assert("restored-activation-and-final-commit-fence", () => {
      NodeAssert.notEqual(restored.generation, retired.generation);
      NodeAssert.equal(restored.isCurrent(), true);
      NodeAssert.deepStrictEqual(restored.binding, retired.binding);
      NodeAssert.equal(Result.isFailure(retiredCommit), true);
      NodeAssert.deepStrictEqual(current.policyBinding, selected);
      NodeAssert.deepStrictEqual(after, history);
    });
    const laterBinding = { ...selected, config: { label: "A later selection" }, revision: 3 };
    const later = yield* policies.resolve(laterBinding);
    const laterRequest = {
      ...policyRequest,
      commandId: CommandId.make("thread-policy-proof:later"),
      expectedBindingRevision: 2,
      selection: laterBinding,
    };
    yield* sink.commitCommand({
      commandId: laterRequest.commandId,
      policyRequest: laterRequest,
      threadId,
      commandType: "thread.policy.rebind",
      acceptedAt: now,
      threadPolicyPins: [{ threadId, pin: later }],
      effects: [],
      events: [
        {
          id: EventId.make("thread-policy-proof:later"),
          type: "thread.policy-bound",
          threadId,
          occurredAt: now,
          payload: { previousBinding: selected, binding: laterBinding },
        },
      ],
    });
    yield* sql`DELETE FROM orchestration_events WHERE command_id = ${policyRequest.commandId}`;
    const recovered = yield* receipts.recoverPolicyCommand(policyRequest);
    yield* assert("original-command-survives-later-binding-and-compaction", () => {
      NodeAssert.equal(recovered.status, "committed");
      if (recovered.status === "committed") NodeAssert.deepStrictEqual(recovered.binding, selected);
    });
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader))), Effect.scoped);

  yield* Effect.gen(function* () {
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const recovered = yield* receipts.recoverPolicyCommand(policyRequest);
    const current = yield* projection.getThreadPolicyHistory(threadId, { projectId });
    const changed = yield* receipts
      .recoverPolicyCommand({
        ...policyRequest,
        selection: { ...selected, config: { label: "Changed request" } },
      })
      .pipe(Effect.flip);
    yield* assert("lost-response-recovery-after-restart-without-plugin", () => {
      NodeAssert.equal(recovered.status, "committed");
      if (recovered.status === "committed") NodeAssert.deepStrictEqual(recovered.binding, selected);
      NodeAssert.equal(current.binding.revision, 3);
      NodeAssert.equal(changed.code, "command-conflict");
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(filename, release, async () => {
          throw new Error("The proof intentionally unloads the plugin before receipt recovery.");
        }),
      ),
    ),
    Effect.scoped,
  );

  yield* Console.log(
    "Emitted thread-kind artifact: exact public module identities, selected binding and ordinary defaults, configuration validation, atomic CAS/history/receipt replay, closed-generation rejection, missing-code reads, restored activation, and exact lost-response recovery after later rebind, event compaction, and plugin loss across reopened SQLite passed. Routing and continuation explicitly delegate to built-in chat; no provider or model call was made.",
  );
});

const command = Command.make("check-thread-policy-runtime", {}, () => checkThreadPolicyRuntime);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
