#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type PluginOperationScope,
} from "@t3tools/contracts";
import { FeatureContextInvocation } from "@t3tools/plugin-api/feature-context";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { FeatureStateJson } from "@t3tools/plugin-api/feature-state";
import {
  contextNotesDomain,
  contextNotesIdentity,
  contextNotesRelease,
  writeContextNote,
} from "@t3tools/plugin-thread-context/context-notes-metadata";
import {
  contextPolicyDomain,
  contextPolicyIdentity,
  contextPolicyRelease,
  setContextPolicy,
} from "@t3tools/plugin-thread-context/context-policy-metadata";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import {
  acquireContextNotesArtifacts,
  acquireContextPolicyArtifacts,
} from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ContextCoordinator from "../src/plugins/ContextCoordinator.ts";
import * as ContextDeliveryStore from "../src/plugins/ContextDeliveryStore.ts";
import * as ContextRegistry from "../src/plugins/ContextRegistry.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import { checkConsumedProviderContext } from "./feature-provider-delivery-proof.ts";

class ContextProofError extends Schema.TaggedError<
  ContextProofError,
  { readonly brand: unique symbol }
>()("ContextProofError", {
  stage: Schema.String,
  cause: Schema.Defect(),
}) {}

class UncertainProviderSend extends Schema.TaggedError<
  UncertainProviderSend,
  { readonly brand: unique symbol }
>()("UncertainProviderSend", {}) {}

const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new ContextProofError({ stage, cause }) });

const sourceInputDecoders = new Map<
  string,
  (input: unknown) => Effect.Effect<unknown, Schema.SchemaError>
>([
  [contextNotesIdentity.pluginId, Schema.decodeUnknownEffect(writeContextNote.input)],
  [contextPolicyIdentity.pluginId, Schema.decodeUnknownEffect(setContextPolicy.input)],
]);

type RemoteModule =
  | typeof import("@t3tools/plugin-thread-context/context-notes-server")
  | typeof import("@t3tools/plugin-thread-context/context-policy-server");

const environmentId = EnvironmentId.make("context-proof-environment-a");
const scope = {
  environmentId,
  projectId: ProjectId.make("context-proof-project"),
  threadId: ThreadId.make("context-proof-thread"),
};

function delivery(
  messageId: string,
  phase: "start" | "steer" = "start",
  budgetBytes = 4_096,
): ContextCoordinator.ContextDeliveryInput {
  return {
    turn: {
      projectId: scope.projectId,
      threadId: scope.threadId,
      runId: RunId.make("context-proof-run"),
      attemptId: RunAttemptId.make("context-proof-attempt"),
      messageId: MessageId.make(messageId),
      providerThreadId: ProviderThreadId.make("context-proof-provider-thread"),
      phase,
      text: "Review the active project.",
    },
    budgetBytes,
    isCurrent: Effect.succeed(true),
  };
}

function runtimeLayer(
  filename: string,
  selectedEnvironment: EnvironmentId,
  releases: ReadonlyArray<FeaturePluginRelease>,
  loader: FeatureRuntime.FeatureRemoteLoader,
) {
  const stores = Layer.mergeAll(
    DomainStore.layer,
    FeatureStateStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ContextDeliveryStore.layer,
  ).pipe(
    Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
    Layer.provideMerge(SecureRandom.layerWebCrypto),
  );
  const infrastructure = Layer.mergeAll(
    stores,
    DomainRegistry.layer,
    TaskRegistry.layer,
    ContextRegistry.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(selectedEnvironment),
    }),
  );
  const features = FeatureRuntime.layerFromSelectionWithDomains(
    { format: 1, plugins: releases.map((release) => ({ enabled: true, release })) },
    loader,
  ).pipe(Layer.provideMerge(infrastructure));
  return ContextCoordinator.layer.pipe(Layer.provideMerge(features));
}

// Seed only fixture-owned domain state through its actual pure command and store transaction.
// Authorization and atomic host intents are exercised by a separate integration proof.
const setSource = Effect.fn("ContextProof.setSource")(function* (
  pluginId: string,
  domainId: string,
  commandId: string,
  input: FeatureStateJson,
) {
  const registry = yield* DomainRegistry.DomainRegistry;
  const store = yield* DomainStore.DomainStore;
  const sql = yield* SqlClient.SqlClient;
  const registration = registry.get(pluginId, domainId);
  if (registration === undefined) {
    return yield* new ContextProofError({ stage: "source", cause: "Fixture domain unavailable." });
  }
  const identity = { pluginId, domainId, scope };
  yield* store.install(pluginId, registration.domain.declaration);
  const snapshot = yield* store.snapshot(identity, registration.domain);
  const command = registration.domain.commands[0]!;
  const decodeInput = sourceInputDecoders.get(pluginId);
  if (decodeInput === undefined)
    return yield* new ContextProofError({ stage: "source", cause: "Unknown fixture input codec." });
  const decoded = yield* decodeInput(input);
  const logicalTime = "2026-11-30T00:00:00.000Z";
  const decision = command.decide({ command: decoded, snapshot, logicalTime, allocatedIds: [] });
  if (Result.isFailure(decision)) {
    return yield* new ContextProofError({ stage: "source", cause: decision.failure });
  }
  const write: DomainStore.DomainWrite = {
    ...identity,
    commandId,
    commandName: command.localId,
    commandVersion: command.version,
    fingerprint: commandId,
    stateVersion: snapshot.stateVersion,
    expectedRevision: snapshot.revision,
    coreRevisions: [],
    logicalTime,
    eventIds: [],
    plan: decision.success,
  };
  return yield* sql.withTransaction(
    store.check(write).pipe(Effect.andThen(store.persist(write, 0))),
  );
});

const checkFeatureContextRuntime = Effect.gen(function* () {
  const notesArtifact = yield* acquireContextNotesArtifacts(0);
  const policyArtifact = yield* acquireContextPolicyArtifacts(0);
  // Deliberately select the optional contributor first; host ordering must still put policy first.
  const releases = [
    contextNotesRelease(notesArtifact.entry),
    contextPolicyRelease(policyArtifact.entry),
  ];
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-context-proof-" });
  const filename = path.join(directory, "environment-a.sqlite");
  const modules = new Map<string, RemoteModule>();
  const loader: FeatureRuntime.FeatureRemoteLoader = async (release) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        artifact: release.artifacts.node,
      },
      featureNodeShares,
    );
    modules.set(release.pluginId, loaded as RemoteModule);
    return loaded;
  };
  let providerCalls = 0;
  const send = (context: string) =>
    Effect.sync(() => {
      providerCalls += 1;
      return context;
    });

  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
    const contexts = yield* ContextRegistry.ContextRegistry;
    yield* assert("identity-and-activation", () => {
      NodeAssert.notEqual(notesArtifact.entry, policyArtifact.entry);
      NodeAssert.equal(runtime.catalog.length, 2);
      NodeAssert.equal(
        runtime.catalog.every((plugin) => plugin.available),
        true,
      );
      for (const release of releases) {
        const remote = modules.get(release.pluginId)!;
        NodeAssert.equal(remote.runtimeIdentity.FeatureContextInvocation, FeatureContextInvocation);
        NodeAssert.equal(remote.runtimeIdentity.effectGen, Effect.gen);
        NodeAssert.equal(remote.runtimeIdentity.contextService, Context.Service);
        NodeAssert.equal(release.artifacts.web, undefined);
        NodeAssert.deepStrictEqual(release.operations, []);
        NodeAssert.deepStrictEqual(release.contributions, []);
      }
    });
    const orderedInput = delivery("context-proof-ordered");
    const ordered = yield* coordinator.deliver(orderedInput, send, () => "uncertain");
    const duplicate = yield* Effect.result(
      coordinator.deliver(orderedInput, send, () => "uncertain"),
    );
    yield* assert("ordering-and-replay", () => {
      NodeAssert.ok(ordered.includes("Project note:"));
      NodeAssert.ok(ordered.indexOf("Project policy:") < ordered.indexOf("Project note:"));
      NodeAssert.equal(duplicate._tag, "Failure");
      if (duplicate._tag === "Failure")
        NodeAssert.equal(duplicate.failure.reason, "already-delivered");
      NodeAssert.equal(providerCalls, 1);
    });
    const policyBlock = ordered.split("\n\n")[0]!;
    const bounded = yield* coordinator.deliver(
      delivery(
        "context-proof-budget",
        "start",
        new TextEncoder().encode(policyBlock).byteLength + 2,
      ),
      send,
      () => "uncertain",
    );
    yield* assert("shared-budget", () => {
      NodeAssert.equal(bounded, policyBlock);
      NodeAssert.equal(bounded.includes("Project note:"), false);
    });

    yield* checkConsumedProviderContext(scope);

    const notes = contexts.get(contextNotesIdentity.pluginId, "notes")!;
    const request = { ...orderedInput.turn, scope };
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Remote errors are translated at this CLI proof boundary.
    const beforeDeletion = yield* notes.implementation.collect(request).pipe(
      Effect.provideService(FeatureContextInvocation, notes.invocation(request)),
      Effect.mapError((cause) => new ContextProofError({ stage: "source", cause })),
    );
    yield* setSource(contextNotesIdentity.pluginId, contextNotesDomain.localId, "delete-note", {
      text: null,
    });
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Remote errors are translated at this CLI proof boundary.
    const stillValid = yield* notes.implementation.revalidate(request, beforeDeletion).pipe(
      Effect.provideService(FeatureContextInvocation, notes.invocation(request)),
      Effect.mapError((cause) => new ContextProofError({ stage: "revalidation", cause })),
    );
    const deleted = yield* coordinator.deliver(
      delivery("context-proof-deleted"),
      send,
      () => "uncertain",
    );
    yield* assert("source-deletion", () => {
      NodeAssert.equal(stillValid, false);
      NodeAssert.equal(deleted.includes("Project note:"), false);
      NodeAssert.ok(deleted.includes("Project policy:"));
    });

    yield* setSource(contextPolicyIdentity.pluginId, contextPolicyDomain.localId, "delete-policy", {
      instruction: null,
    });
    const beforeRequiredFailure = providerCalls;
    const missing = yield* Effect.result(
      coordinator.deliver(delivery("context-proof-missing"), send, () => "uncertain"),
    );
    yield* assert("required-source", () => {
      NodeAssert.equal(missing._tag, "Failure");
      NodeAssert.equal(providerCalls, beforeRequiredFailure);
    });
    yield* setSource(
      contextPolicyIdentity.pluginId,
      contextPolicyDomain.localId,
      "restore-policy",
      {
        instruction: "Require review before publication.",
      },
    );

    const uncertainInput = delivery("context-proof-uncertain");
    const uncertain = yield* Effect.result(
      coordinator.deliver(
        uncertainInput,
        () =>
          Effect.sync(() => {
            providerCalls += 1;
          }).pipe(Effect.andThen(Effect.fail(new UncertainProviderSend({})))),
        () => "uncertain",
      ),
    );
    const beforeUncertainReplay = providerCalls;
    const replay = yield* Effect.result(
      coordinator.deliver(uncertainInput, send, () => "uncertain"),
    );
    yield* assert("uncertain-delivery", () => {
      NodeAssert.equal(uncertain._tag, "Failure");
      NodeAssert.equal(replay._tag, "Failure");
      if (replay._tag === "Failure") NodeAssert.equal(replay.failure.reason, "uncertain");
      NodeAssert.equal(providerCalls, beforeUncertainReplay);
    });
    const steer = yield* coordinator.deliver(
      delivery("context-proof-steer", "steer"),
      send,
      () => "uncertain",
    );
    const receipts = yield* journal.read(scope);
    const noteReceipts = yield* notes.invocation(request).readDeliveries;
    const policy = contexts.get(contextPolicyIdentity.pluginId, "policy")!;
    const history = yield* modules
      .get(contextPolicyIdentity.pluginId)!
      .runtimeIdentity.inspectDeliveryHistory("project-policy")
      .pipe(Effect.provideService(FeatureContextInvocation, policy.invocation(request)));
    yield* assert("emitted-owner-history-and-observations", () => {
      NodeAssert.equal(history.page.items.length, 1);
      NodeAssert.notEqual(history.page.nextCursor, null);
      NodeAssert.ok(history.observations.items.length > history.page.items.length);
      NodeAssert.ok(
        history.observations.items.every((item) => item.receipt.contributorId === "policy"),
      );
      NodeAssert.ok(history.observations.items.some((item) => item.receipt.status === "uncertain"));
      NodeAssert.equal(history.page.items[0]?.nativeSession.retention, "unknown");
      NodeAssert.equal(history.nativeSession.id, history.page.items[0]?.nativeSession.id);
      NodeAssert.equal(JSON.stringify(history).includes("Project policy:"), false);
    });
    const policyReceipts = yield* policy.invocation(request).readDeliveries;
    const otherThreadReceipts = yield* notes.invocation({
      ...request,
      scope: { ...scope, threadId: ThreadId.make("context-proof-other-thread") },
    }).readDeliveries;
    yield* assert("steering-and-receipts", () => {
      NodeAssert.ok(steer.includes("Require review before publication."));
      NodeAssert.equal(
        receipts.find((receipt) => receipt.request.messageId === "context-proof-ordered")?.status,
        "accepted",
      );
      NodeAssert.equal(
        receipts.find((receipt) => receipt.request.messageId === "context-proof-uncertain")?.status,
        "uncertain",
      );
      NodeAssert.equal(
        receipts.find((receipt) => receipt.request.messageId === "context-proof-steer")?.request
          .phase,
        "steer",
      );
      NodeAssert.equal(
        receipts.find((receipt) => receipt.request.messageId === "context-proof-steer")?.plan[0]
          ?.items[0]?.sourceRevision,
        "2",
      );
    });
    yield* assert("scoped-opaque-receipt-capability", () => {
      NodeAssert.ok(noteReceipts.length > 0);
      NodeAssert.ok(policyReceipts.length > 0);
      NodeAssert.equal(
        noteReceipts.every(
          (receipt) =>
            receipt.contributorId === "notes" &&
            receipt.releaseId === contextNotesIdentity.releaseId,
        ),
        true,
      );
      NodeAssert.equal(
        policyReceipts.every(
          (receipt) =>
            receipt.contributorId === "policy" &&
            receipt.releaseId === contextPolicyIdentity.releaseId,
        ),
        true,
      );
      const deliveredNote = noteReceipts.find(
        (receipt) => receipt.messageId === "context-proof-ordered",
      )!;
      NodeAssert.equal(deliveredNote.status, "accepted");
      NodeAssert.deepStrictEqual(
        deliveredNote.sources,
        beforeDeletion.map(({ text: _text, ...source }) => source),
      );
      NodeAssert.equal(
        deliveredNote.planDigest,
        receipts.find((receipt) => receipt.deliveryId === deliveredNote.deliveryId)?.planDigest,
      );
      NodeAssert.ok(deliveredNote.planDigest.length > 0);
      NodeAssert.equal(
        policyReceipts.find((receipt) => receipt.messageId === "context-proof-uncertain")?.status,
        "uncertain",
      );
      NodeAssert.equal(
        policyReceipts.find((receipt) => receipt.messageId === "context-proof-steer")?.phase,
        "steer",
      );
      for (const receipt of [...noteReceipts, ...policyReceipts]) {
        NodeAssert.equal("text" in receipt || "request" in receipt || "plan" in receipt, false);
        NodeAssert.equal(
          receipt.sources.some((source) => "text" in source),
          false,
        );
      }
      NodeAssert.deepStrictEqual(otherThreadReceipts, []);
    });
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, environmentId, releases, loader))),
    Effect.scoped,
  );

  yield* Effect.gen(function* () {
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
    const beforeMissingArtifact = providerCalls;
    const missing = yield* Effect.result(
      coordinator.deliver(delivery("context-proof-missing-artifact"), send, () => "uncertain"),
    );
    const retained = yield* journal.read(scope);
    yield* assert("absent-code-and-reopen", () => {
      NodeAssert.equal(missing._tag, "Failure");
      NodeAssert.equal(providerCalls, beforeMissingArtifact);
      NodeAssert.equal(
        retained.some((receipt) => receipt.status === "uncertain"),
        true,
      );
      NodeAssert.equal(
        retained.some((receipt) => receipt.status === "accepted"),
        true,
      );
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(filename, environmentId, releases, (release) =>
          release.pluginId === contextPolicyIdentity.pluginId
            ? Promise.reject(new Error("Required policy artifact unavailable."))
            : loader(release),
        ),
      ),
    ),
    Effect.scoped,
  );

  const otherEnvironment = EnvironmentId.make("context-proof-environment-b");
  const otherScope: PluginOperationScope = { ...scope, environmentId: otherEnvironment };
  yield* Effect.gen(function* () {
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
    const empty = yield* journal.read(otherScope);
    const independent = yield* coordinator.deliver(
      delivery("context-proof-ordered"),
      send,
      () => "uncertain",
    );
    const receipts = yield* journal.read(otherScope);
    const contexts = yield* ContextRegistry.ContextRegistry;
    const noteReceipts = yield* contexts.get(contextNotesIdentity.pluginId, "notes")!.invocation({
      ...delivery("context-proof-ordered").turn,
      scope: otherScope,
    }).readDeliveries;
    yield* assert("environment-isolation", () => {
      NodeAssert.deepStrictEqual(empty, []);
      NodeAssert.ok(independent.includes("Prefer small changes that keep existing behavior."));
      NodeAssert.equal(independent.includes("Require review before publication."), false);
      NodeAssert.equal(receipts.length, 1);
      NodeAssert.equal(receipts[0]?.request.scope.environmentId, otherEnvironment);
      NodeAssert.equal(noteReceipts.length, 1);
      NodeAssert.equal(noteReceipts[0]?.messageId, "context-proof-ordered");
      NodeAssert.equal(noteReceipts[0]?.status, "accepted");
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(
          path.join(directory, "environment-b.sqlite"),
          otherEnvironment,
          releases,
          loader,
        ),
      ),
    ),
    Effect.scoped,
  );

  yield* Console.log(
    "Two independent context artifacts and a controlled provider: exact host bindings, Node-only activation, shared budgeting, source-deletion revalidation, required-source and missing-code blocking, consumed native input with lost acknowledgement, accepted/uncertain receipts, scoped receipt reads, paginated source history, native-session identity, durable observation catch-up, replay prevention, steering, reopened SQLite and environment isolation passed.",
  );
});

const command = Command.make("check-feature-context-runtime", {}, () => checkFeatureContextRuntime);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
