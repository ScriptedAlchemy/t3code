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
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { FeatureContextInvocation } from "@t3tools/plugin-api/feature-context";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { notes, policy, setSource } from "@t3tools/plugin-thread-context/context-sources";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import { makeThread, threadCreatedEvent } from "../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../src/orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ContextCoordinator from "../src/plugins/ContextCoordinator.ts";
import * as ContextDeliveryStore from "../src/plugins/ContextDeliveryStore.ts";
import * as ContextRegistry from "../src/plugins/ContextRegistry.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import { projectContextTurn } from "../src/plugins/testing/ContextDelivery.fixture.ts";

class LostAcknowledgement extends Schema.TaggedError<LostAcknowledgement>()(
  "LostAcknowledgement",
  {},
) {}

const scope = {
  environmentId: EnvironmentId.make("fixture-a"),
  projectId: ProjectId.make("context-project"),
  threadId: ThreadId.make("context-thread"),
};

function delivery(
  id: string,
  phase: "start" | "steer" = "start",
  budgetBytes: ContextCoordinator.ContextDeliveryInput["budgetBytes"] = 4096,
): ContextCoordinator.ContextDeliveryInput {
  return {
    turn: {
      projectId: scope.projectId,
      threadId: scope.threadId,
      runId: RunId.make("context-run"),
      attemptId: RunAttemptId.make("context-attempt"),
      messageId: MessageId.make(id),
      providerThreadId: ProviderThreadId.make("context-provider"),
      phase,
      text: "Review this example.",
    },
    budgetBytes,
    isCurrent: Effect.succeed(true),
  };
}

const seed = Effect.fn("ContextProof.seed")(function* (environmentId: EnvironmentId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const thread = makeThread(scope.threadId, DateTime.makeUnsafe("2026-12-01T00:00:00Z"), {
    projectId: scope.projectId,
  });
  yield* projections.apply(threadCreatedEvent("context-created", thread));
  yield* projectContextTurn({ ...delivery("ordered").turn, scope: { ...scope, environmentId } });
});

const load: FeatureRuntime.FeatureRemoteLoader = async (release) => {
  const remote = (await loadNodePluginArtifact(
    {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      artifact: release.artifacts.node,
    },
    featureNodeShares,
  )) as Pick<
    typeof import("../../../examples/plugin-thread-context/src/contextServer.ts"),
    "runtimeIdentity"
  >;
  NodeAssert.equal(remote.runtimeIdentity.FeatureContextInvocation, FeatureContextInvocation);
  NodeAssert.equal(remote.runtimeIdentity.effectGen, Effect.gen);
  NodeAssert.equal(remote.runtimeIdentity.contextService, Context.Service);
  return remote;
};

function host(
  filename: string,
  environmentId: EnvironmentId,
  releases: ReadonlyArray<FeaturePluginRelease>,
  loader = load,
) {
  const selection = { format: 1, plugins: releases.map((release) => ({ enabled: true, release })) };
  return Layer.fresh(
    FeatureRuntime.layerFromSelection(selection, loader).pipe(
      Layer.provideMerge(Layer.merge(ContextCoordinator.layer, DomainCommit.layer)),
      Layer.provideMerge(
        Layer.mergeAll(
          RuntimeLayer.layerEventSink,
          FeatureStateStore.layer,
          DomainRegistry.layer,
          TaskRegistry.layer,
          ContextDeliveryStore.layer,
          ContextRegistry.layer,
          ProjectStore.layer,
          ProjectionStore.layer,
        ),
      ),
      Layer.provideMerge(DomainStore.layer),
      Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
      Layer.provide(SecureRandom.layerWebCrypto),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );
}

const proof = Effect.gen(function* () {
  const first = yield* acquireThreadContextArtifacts(0, "context-notes-node");
  const second = yield* acquireThreadContextArtifacts(0, "context-policy-node");
  NodeAssert.notEqual(first.entry, second.entry);
  const releases = [notes.release(first.entry), policy.release(second.entry)];
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-context-proof-" });
  const filename = path.join(directory, "context.sqlite");
  let sends = 0;
  const send = (context: string) =>
    Effect.sync(() => {
      sends++;
      return context;
    });
  const uncertain = () => "uncertain" as const;

  yield* Effect.gen(function* () {
    yield* seed(scope.environmentId);
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const contexts = yield* ContextRegistry.ContextRegistry;
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    const commits = yield* DomainCommit.DomainCommit;
    const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
    NodeAssert.deepEqual(
      runtime.catalog.map((entry) => entry.available),
      [true, true],
    );
    const registration = (source: typeof notes) =>
      contexts.get(source.identity.pluginId, source.declaration.localId)!;
    const change = (source: typeof notes, id: string, text: string | null) =>
      commits.execute(
        {
          ...source.identity,
          domainId: source.domain.localId,
          generation: registration(source).generation,
          scope,
          commandName: setSource.localId,
          commandVersion: setSource.version,
          commandId: CommandId.make(id),
          requestId: id,
          input: { text },
        },
        {
          sessionId: "fixture-session",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        },
      );

    const ordered = yield* coordinator.deliver(delivery("ordered"), send, uncertain);
    const [policyBlock, noteBlock] = ordered.split("\n\n");
    NodeAssert.match(policyBlock!, /Project policy:/);
    NodeAssert.match(noteBlock!, /Project note:/);
    const limit = new TextEncoder().encode(policyBlock).length + 2;
    NodeAssert.equal(
      yield* coordinator.deliver(delivery("bounded", "start", limit), send, uncertain),
      policyBlock,
    );
    const tooSmall = yield* Effect.flip(
      coordinator.deliver(delivery("small", "start", limit - 1), send, uncertain),
    );
    NodeAssert.equal(tooSmall.reason, "budget");
    NodeAssert.equal(sends, 2);

    // The first budget read falls between collection and revalidation, outside the final transaction.
    const deleteNote = yield* Effect.cached(
      change(notes, "remove-note", null).pipe(Effect.as(4096), Effect.orDie),
    );
    const replanned = yield* coordinator.deliver(
      delivery("deleted", "start", deleteNote),
      send,
      uncertain,
    );
    NodeAssert.equal(replanned, policyBlock);
    const removePolicy = yield* Effect.cached(
      change(policy, "remove-policy", null).pipe(Effect.as(4096), Effect.orDie),
    );
    const stale = yield* Effect.flip(
      coordinator.deliver(delivery("stale", "start", removePolicy), send, uncertain),
    );
    NodeAssert.equal(stale.reason, "stale");
    yield* Effect.flip(coordinator.deliver(delivery("missing"), send, uncertain));
    NodeAssert.equal(sends, 3);
    yield* change(policy, "restore-policy", "Require review before publication.");

    yield* Effect.flip(
      coordinator.deliver(
        delivery("lost"),
        (context) => send(context).pipe(Effect.andThen(Effect.fail(new LostAcknowledgement({})))),
        uncertain,
      ),
    );
    const steer = yield* coordinator.deliver(delivery("steer", "steer"), send, uncertain);
    NodeAssert.match(steer, /Require review before publication/);
    NodeAssert.doesNotMatch(steer, /Project note:/);
    NodeAssert.equal(sends, 5);

    const request = { ...delivery("ordered").turn, scope };
    const noteReceipts = yield* registration(notes).invocation(request).readDeliveries;
    const policyReceipts = yield* registration(policy).invocation(request).readDeliveries;
    const records = yield* journal.read(scope);
    for (const [source, receipts] of [
      [notes, noteReceipts],
      [policy, policyReceipts],
    ] as const) {
      NodeAssert.ok(receipts.length > 0);
      for (const receipt of receipts) {
        NodeAssert.equal(receipt.contributorId, source.declaration.localId);
        NodeAssert.equal(receipt.releaseId, source.identity.releaseId);
        NodeAssert.equal(
          receipt.planDigest,
          records.find((row) => row.deliveryId === receipt.deliveryId)?.planDigest,
        );
        NodeAssert.ok(receipt.planDigest.length > 0);
        NodeAssert.equal("text" in receipt || "plan" in receipt || "request" in receipt, false);
        NodeAssert.ok(
          receipt.sources.every(
            (item) => !("text" in item) && item.localId === source.declaration.localId,
          ),
        );
      }
    }
    NodeAssert.deepEqual(
      noteReceipts.filter((r) => r.status === "accepted").map((r) => r.messageId),
      ["ordered"],
    );
    NodeAssert.equal(policyReceipts.find((r) => r.messageId === "lost")?.status, "uncertain");
    const steered = policyReceipts.find((r) => r.messageId === "steer");
    NodeAssert.equal(steered?.phase, "steer");
    NodeAssert.equal(steered?.sources[0]?.sourceRevision, "2");
    NodeAssert.deepEqual(
      yield* registration(notes).invocation({
        ...request,
        scope: { ...scope, threadId: ThreadId.make("other-thread") },
      }).readDeliveries,
      [],
    );
    for (let index = 0; index < 100; index++) {
      yield* coordinator.deliver(delivery("recent-" + index), Effect.succeed, uncertain);
    }
    const recent = yield* registration(policy).invocation(request).readDeliveries;
    NodeAssert.equal(recent.length, 100);
    NodeAssert.equal(recent[0]?.messageId, "recent-99");
    NodeAssert.equal(recent.at(-1)?.messageId, "recent-0");
    NodeAssert.deepEqual(
      yield* registration(notes).invocation(request).readDeliveries,
      noteReceipts,
    );
  }).pipe(Effect.provide(host(filename, scope.environmentId, releases)), Effect.scoped);

  yield* Effect.gen(function* () {
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    for (const [id, reason] of [
      ["ordered", "already-delivered"],
      ["lost", "uncertain"],
    ] as const) {
      const input = delivery(id);
      const replay = yield* Effect.flip(
        coordinator.deliver(
          {
            ...input,
            turn: {
              ...input.turn,
              providerThreadId: ProviderThreadId.make("replacement"),
              nativeThreadId: "replacement",
            },
          },
          send,
          uncertain,
        ),
      );
      NodeAssert.equal(replay.reason, reason);
    }
    NodeAssert.equal(yield* coordinator.deliver(delivery("plain"), send, uncertain), "");
    NodeAssert.equal(sends, 6);
  }).pipe(Effect.provide(host(filename, scope.environmentId, [])), Effect.scoped);

  yield* Effect.gen(function* () {
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    const failure = yield* Effect.flip(
      coordinator.deliver(delivery("missing-artifact"), send, uncertain),
    );
    NodeAssert.equal(failure.reason, "unavailable");
    NodeAssert.equal(sends, 6);
  }).pipe(
    Effect.provide(
      host(filename, scope.environmentId, releases, (release) =>
        release.pluginId === policy.identity.pluginId
          ? Promise.reject(new Error("Missing policy fixture"))
          : load(release),
      ),
    ),
    Effect.scoped,
  );

  const other = EnvironmentId.make("fixture-b");
  yield* Effect.gen(function* () {
    yield* seed(other);
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
    const otherScope = { ...scope, environmentId: other };
    NodeAssert.deepEqual(yield* journal.read(otherScope), []);
    const independent = yield* coordinator.deliver(delivery("ordered"), send, uncertain);
    NodeAssert.match(independent, /Project note:/);
    NodeAssert.doesNotMatch(independent, /Require review before publication/);
    NodeAssert.equal((yield* journal.read(otherScope)).length, 1);
  }).pipe(
    Effect.provide(host(path.join(directory, "other.sqlite"), other, releases)),
    Effect.scoped,
  );
  yield* Console.log(
    "Verified both Node containers, shared host services, budgets, source changes, steering, private receipts, SQLite replay protection and environment isolation.",
  );
});

if (import.meta.main) {
  Command.run(
    Command.make("check-feature-context-runtime", {}, () => proof),
    { version: "0.0.0" },
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
