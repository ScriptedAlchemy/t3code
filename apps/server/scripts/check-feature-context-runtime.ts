#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  ProviderInstanceId,
  type OrchestrationV2AppThread,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type PluginOperationScope,
} from "@t3tools/contracts";
import {
  FeatureContextInvocation,
  FeatureContextObservationPage,
} from "@t3tools/plugin-api/feature-context";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import { unavailableEvidence } from "../src/plugins/FeatureEvidenceHost.ts";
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
import * as HostProcess from "@t3tools/shared/HostProcess";
import { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import {
  FeatureServiceInvocation,
  FeatureServices,
  FeatureServiceError,
} from "@t3tools/plugin-api/feature-services";
import { unavailableProjectStorage } from "../src/plugins/FeatureProjectStorageStore.ts";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import {
  acquireContextNotesArtifacts,
  acquireContextPolicyArtifacts,
} from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as FeatureEvidenceHost from "../src/plugins/FeatureEvidenceHost.ts";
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
    OrchestrationEventStore.layer,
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
  ).pipe(Layer.provideMerge(FeatureEvidenceHost.layer.pipe(Layer.provideMerge(infrastructure))));
  return ContextCoordinator.layer.pipe(Layer.provideMerge(features));
}

const seedEvidenceScope = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  if (Option.isSome(yield* projects.get(scope.projectId))) return;
  const now = DateTime.makeUnsafe("2026-12-10T00:00:00.000Z");
  const instanceId = ProviderInstanceId.make("context-proof-provider");
  const thread: OrchestrationV2AppThread = {
    id: scope.threadId,
    projectId: scope.projectId,
    title: "Context proof",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "fixture" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: scope.threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const project = yield* events.appendProjectEvent({
        eventId: EventId.make("context-proof-project-created"),
        aggregateKind: "project",
        aggregateId: scope.projectId,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        occurredAt: DateTime.formatIso(now),
        type: "project.created",
        payload: {
          projectId: scope.projectId,
          title: "Context proof",
          workspaceRoot: "/fixture",
          defaultModelSelection: null,
          scripts: [],
          createdAt: DateTime.formatIso(now),
          updatedAt: DateTime.formatIso(now),
        },
      });
      yield* projects.apply(project);
      const change = {
        id: EventId.make("context-proof-thread-created"),
        type: "thread.created" as const,
        threadId: scope.threadId,
        occurredAt: now,
        payload: thread,
      };
      yield* events.appendAgentEvents({ events: [change] });
      yield* projections.apply(change);
    }),
  );
});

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
  if (!("decide" in command)) {
    return yield* new ContextProofError({
      stage: "source",
      cause: "Expected a pure fixture command.",
    });
  }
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
    yield* seedEvidenceScope;
    yield* setSource(
      contextPolicyIdentity.pluginId,
      contextPolicyDomain.localId,
      "prepare-transition",
      {
        instruction: "Keep repository changes confined to the active project.",
        restartSummary: "Canonical decisions from the independently emitted context plugin.",
      },
    );
    const transition = yield* coordinator.prepareSessionTransition({
      turn: { ...delivery("transition").turn, nativeThreadId: "native:before" },
      coverage: Effect.succeed({ fromRunOrdinal: 1, throughRunOrdinal: 2 }),
      budgetBytes: 4_096,
      isCurrent: Effect.succeed(true),
      isGenerationCurrent: () => true,
    });
    yield* assert("emitted-session-transition", () => {
      NodeAssert.equal(transition._tag, "Some");
      if (transition._tag === "Some") {
        NodeAssert.equal(
          transition.value.summary,
          "Canonical decisions from the independently emitted context plugin.",
        );
        NodeAssert.equal(
          transition.value.coverage.revision,
          OrchestrationEventStore.evidenceRevision(2, "execution"),
        );
      }
    });
    if (transition._tag === "Some") {
      const valid = yield* transition.value.isCurrent;
      yield* assert("transition-freshness", () => NodeAssert.equal(valid, true));
      yield* setSource(
        contextPolicyIdentity.pluginId,
        contextPolicyDomain.localId,
        "remove-transition",
        {
          instruction: "Keep repository changes confined to the active project.",
        },
      );
      const stale = yield* transition.value.isCurrent;
      yield* assert("transition-domain-fence", () => NodeAssert.equal(stale, false));
    }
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
      Effect.provideService(
        FeatureEvidence,
        notes.evidence?.(request.scope, Effect.succeed(true)) ?? unavailableEvidence("undeclared"),
      ),
      Effect.provideService(
        FeatureProjectStorage,
        notes.projectStorage ?? unavailableProjectStorage.reader,
      ),
      Effect.provideService(
        FeatureServices,
        notes.services ?? {
          resolve: () => Effect.fail(new FeatureServiceError({ reason: "undeclared" })),
        },
      ),
      Effect.provideService(FeatureServiceInvocation, {
        scope: { type: "thread", ...scope },
        principal: { runId: request.runId },
        pluginId: notes.pluginId,
        consumerPluginId: notes.pluginId,
      }),
      Effect.mapError((cause) => new ContextProofError({ stage: "source", cause })),
    );
    yield* setSource(contextNotesIdentity.pluginId, contextNotesDomain.localId, "delete-note", {
      text: null,
    });
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Remote errors are translated at this CLI proof boundary.
    const stillValid = yield* notes.implementation.revalidate(request, beforeDeletion).pipe(
      Effect.provideService(FeatureContextInvocation, notes.invocation(request)),
      Effect.provideService(
        FeatureEvidence,
        notes.evidence?.(request.scope, Effect.succeed(true)) ?? unavailableEvidence("undeclared"),
      ),
      Effect.provideService(
        FeatureProjectStorage,
        notes.projectStorage ?? unavailableProjectStorage.reader,
      ),
      Effect.provideService(
        FeatureServices,
        notes.services ?? {
          resolve: () => Effect.fail(new FeatureServiceError({ reason: "undeclared" })),
        },
      ),
      Effect.provideService(FeatureServiceInvocation, {
        scope: { type: "thread", ...scope },
        principal: { runId: request.runId },
        pluginId: notes.pluginId,
        consumerPluginId: notes.pluginId,
      }),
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
        "4",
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
    "Two independent context artifacts and a controlled provider: exact host bindings, Node-only activation, shared budgeting, canonical session-transition coverage and mutable-source fencing, source-deletion revalidation, required-source and missing-code blocking, consumed native input with lost acknowledgement, accepted/uncertain receipts, scoped receipt reads, paginated source history, native-session identity, durable observation catch-up, replay prevention, steering, reopened SQLite and environment isolation passed.",
  );
});

const RecoveryPhase = Schema.Literals(["unsent", "pending", "missing", "accepted", "recovered"]);
type RecoveryPhase = typeof RecoveryPhase.Type;
const RecoveryCheckpoint = Schema.Struct({
  phase: RecoveryPhase,
  pid: Schema.Int,
  cursor: Schema.String,
  deliveries: Schema.Array(
    Schema.Struct({
      deliveryId: Schema.String,
      messageId: Schema.String,
      planDigest: Schema.String,
      status: ContextDeliveryStore.DeliveryStatus,
      storedStatus: ContextDeliveryStore.DeliveryStatus,
    }),
  ),
  observations: Schema.optionalKey(FeatureContextObservationPage),
});
const encodeRecoveryCheckpoint = Schema.encodeEffect(Schema.fromJsonString(RecoveryCheckpoint));
const decodeRecoveryCheckpoint = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RecoveryCheckpoint),
);
const recoveryPrefix = "T3_CONTEXT_RECOVERY_CHECKPOINT ";
const unsentMessage = "context-crash-before-dispatch";
const consumedMessage = "context-crash-after-consumption";

const runRecoveryChild = Effect.fn("ContextProof.recoveryChild")(function* (input: {
  readonly phase: RecoveryPhase;
  readonly filename: string;
  readonly notesEntry: string;
  readonly policyEntry: string;
  readonly providerJournal: string;
  readonly finalizedPath: string;
  readonly cursor: string;
}) {
  const releases = [contextNotesRelease(input.notesEntry), contextPolicyRelease(input.policyEntry)];
  const loader: FeatureRuntime.FeatureRemoteLoader = (release) =>
    input.phase === "missing"
      ? Promise.reject(new Error("Context artifacts are absent after the crash."))
      : loadNodePluginArtifact(
          {
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            artifact: release.artifacts.node,
          },
          featureNodeShares,
        );
  yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sql = yield* SqlClient.SqlClient;
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
    const registry = yield* ContextRegistry.ContextRegistry;
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    yield* Effect.addFinalizer(() =>
      fs.writeFileString(input.finalizedPath, "closed").pipe(Effect.orDie),
    );
    yield* assert("recovery-loads-only-the-selected-emitted-artifacts", () => {
      NodeAssert.equal(runtime.catalog.length, 2);
      NodeAssert.ok(
        runtime.catalog.every((entry) => entry.available === (input.phase !== "missing")),
      );
    });
    let cursor = input.cursor;
    const checkpoint = Effect.fn("ContextProof.recoveryCheckpoint")(function* (
      observations?: FeatureContextObservationPage,
    ) {
      const stored = yield* sql<{
        delivery_id: string;
        status: ContextDeliveryStore.DeliveryStatus;
      }>`SELECT delivery_id, status FROM plugin_context_deliveries`;
      const deliveries = (yield* journal.read(scope)).map((receipt) => ({
        deliveryId: receipt.deliveryId,
        messageId: receipt.request.messageId,
        planDigest: receipt.planDigest,
        status: receipt.status,
        storedStatus: stored.find((row) => row.delivery_id === receipt.deliveryId)!.status,
      }));
      yield* Console.log(
        recoveryPrefix +
          (yield* encodeRecoveryCheckpoint({
            phase: input.phase,
            pid: process.pid,
            cursor,
            deliveries,
            ...(observations === undefined ? {} : { observations }),
          })),
      );
    });
    // This durable marker is a controlled provider effect, not evidence of native/model execution.
    const consume = Effect.fn("ContextProof.controlledConsumption")(function* (
      messageId: string,
      context: string,
    ) {
      yield* assert("consumed-input-contains-both-emitted-contributors", () => {
        NodeAssert.ok(context.includes("Project policy:"));
        NodeAssert.ok(context.includes("Project note:"));
      });
      yield* fs.writeFileString(input.providerJournal, `${messageId}\n`, { flag: "a" });
    });
    const refuseReplay = Effect.fn("ContextProof.refuseReplay")(function* (
      messageId: string,
      reason: "uncertain" | "already-delivered",
    ) {
      const replay = yield* Effect.result(coordinator.checkReplay(delivery(messageId).turn));
      yield* assert("crashed-delivery-cannot-be-replayed", () => {
        NodeAssert.equal(replay._tag, "Failure");
        if (replay._tag === "Failure") NodeAssert.equal(replay.failure.reason, reason);
      });
      if (input.phase !== "missing") {
        const dispatched = yield* Effect.result(
          coordinator.deliver(
            delivery(messageId),
            (context) => consume(messageId, context),
            () => "uncertain",
          ),
        );
        yield* assert("restored-dispatch-refuses-the-same-provider-input", () => {
          NodeAssert.equal(dispatched._tag, "Failure");
          if (dispatched._tag === "Failure") {
            NodeAssert.equal(dispatched.failure._tag, "ContextDeliveryError");
            if (dispatched.failure._tag === "ContextDeliveryError")
              NodeAssert.equal(dispatched.failure.reason, reason);
          }
        });
      }
    });

    if (input.phase === "unsent") {
      cursor = (yield* journal.observations(scope, contextPolicyIdentity.pluginId, {})).cursor;
      let prepared = false;
      const rejected = yield* Effect.result(
        coordinator.deliver(
          {
            ...delivery(unsentMessage),
            isCurrent: Effect.sync(() => !prepared),
            onPrepared: () => {
              prepared = true;
            },
          },
          (context) => consume(unsentMessage, context),
          () => "uncertain",
        ),
      );
      const consumed = yield* fs.exists(input.providerJournal);
      yield* assert("pre-dispatch-refusal-is-known-unsent", () => {
        NodeAssert.equal(rejected._tag, "Failure");
        if (rejected._tag === "Failure") {
          NodeAssert.equal(rejected.failure._tag, "ContextPreparationError");
          if (rejected.failure._tag === "ContextPreparationError")
            NodeAssert.equal(rejected.failure.reason, "stale");
        }
        NodeAssert.equal(consumed, false);
      });
      yield* coordinator.checkReplay(delivery(unsentMessage).turn);
    } else if (input.phase === "pending") {
      return yield* coordinator.deliver(
        delivery(consumedMessage),
        (context) =>
          consume(consumedMessage, context).pipe(
            Effect.andThen(checkpoint()),
            Effect.andThen(Effect.never),
          ),
        () => "uncertain",
      );
    } else if (input.phase === "missing") {
      yield* coordinator.checkReplay(delivery(unsentMessage).turn);
      yield* refuseReplay(consumedMessage, "uncertain");
    } else if (input.phase === "accepted") {
      yield* refuseReplay(consumedMessage, "uncertain");
      yield* coordinator.deliver(
        delivery(unsentMessage),
        (context) => consume(unsentMessage, context),
        () => "uncertain",
      );
    } else {
      yield* refuseReplay(consumedMessage, "uncertain");
      yield* refuseReplay(unsentMessage, "already-delivered");
      const policy = registry.get(contextPolicyIdentity.pluginId, "policy")!;
      const invocation = policy.invocation({ ...delivery(unsentMessage).turn, scope });
      const observations = yield* invocation.readDeliveryObservations({ cursor });
      const replay = yield* invocation.readDeliveryObservations({ cursor });
      const caughtUp = yield* invocation.readDeliveryObservations({ cursor: observations.cursor });
      yield* assert("restored-plugin-catches-up-once-without-replaying-provider-input", () => {
        NodeAssert.equal(observations.resync, undefined);
        NodeAssert.equal(observations.hasMore, false);
        NodeAssert.ok(
          observations.items.some(
            ({ receipt }) => receipt.messageId === unsentMessage && receipt.status === "accepted",
          ),
        );
        NodeAssert.ok(
          observations.items.some(
            ({ receipt }) =>
              receipt.messageId === consumedMessage && receipt.status === "uncertain",
          ),
        );
        NodeAssert.ok(
          observations.items.every(({ receipt }) => receipt.contributorId === "policy"),
        );
        NodeAssert.deepStrictEqual(replay, observations);
        NodeAssert.deepStrictEqual(caughtUp.items, []);
        NodeAssert.equal(caughtUp.resync, undefined);
      });
      yield* checkpoint(observations);
      return;
    }
    yield* checkpoint();
    if (input.phase !== "missing") return yield* Effect.never;
  }).pipe(
    Effect.provide(runtimeLayer(input.filename, environmentId, releases, loader)),
    Effect.scoped,
  );
});

const runRecoveryPhase = Effect.fn("ContextProof.recoveryPhase")(
  function* (input: {
    readonly phase: RecoveryPhase;
    readonly directory: string;
    readonly filename: string;
    readonly notesEntry: string;
    readonly policyEntry: string;
    readonly cursor: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const finalizedPath = path.join(input.directory, `${input.phase}.finalized`);
    const child = yield* spawner.spawn(
      ChildProcess.make(
        yield* HostProcess.ExecutablePath,
        [
          yield* path.fromFileUrl(new URL(import.meta.url)),
          "recovery-child",
          "--phase",
          input.phase,
          "--database",
          input.filename,
          "--notes-entry",
          input.notesEntry,
          "--policy-entry",
          input.policyEntry,
          "--provider-journal",
          path.join(input.directory, "controlled-provider.ndjson"),
          "--finalized-path",
          finalizedPath,
          "--cursor",
          input.cursor,
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "inherit", forceKillAfter: "5 seconds" },
      ),
    );
    const checkpoint = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line.startsWith(recoveryPrefix)),
      Stream.mapEffect((line) => decodeRecoveryCheckpoint(line.slice(recoveryPrefix.length))),
      Stream.runHead,
    );
    if (Option.isNone(checkpoint))
      return yield* new ContextProofError({
        stage: "recovery-child-exited",
        cause: { phase: input.phase, code: yield* child.exitCode },
      });
    yield* assert("recovery-checkpoint-belongs-to-the-spawned-child", () => {
      NodeAssert.equal(checkpoint.value.pid, child.pid);
      NodeAssert.notEqual(child.pid, process.pid);
      NodeAssert.equal(checkpoint.value.phase, input.phase);
    });
    const clean = input.phase === "missing" || input.phase === "recovered";
    if (clean) {
      const code = yield* child.exitCode;
      yield* assert("recovery-child-completed", () => NodeAssert.equal(code, 0));
    } else yield* child.kill({ killSignal: "SIGKILL" });
    const finalized = yield* fs.exists(finalizedPath);
    yield* assert("only-clean-exits-run-finalizers", () => NodeAssert.equal(finalized, clean));
    return checkpoint.value;
  },
  Effect.scoped,
  Effect.timeout("45 seconds"),
);

const checkContextProcessRecovery = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-context-process-recovery-" });
  const notes = yield* acquireContextNotesArtifacts(0);
  const policy = yield* acquireContextPolicyArtifacts(0);
  const input = {
    directory,
    filename: path.join(directory, "state.sqlite"),
    notesEntry: notes.entry,
    policyEntry: policy.entry,
    cursor: "",
  };
  const unsent = yield* runRecoveryPhase({ ...input, phase: "unsent" });
  const continued = { ...input, cursor: unsent.cursor };
  const pending = yield* runRecoveryPhase({ ...continued, phase: "pending" });
  const missing = yield* runRecoveryPhase({ ...continued, phase: "missing" });
  const accepted = yield* runRecoveryPhase({ ...continued, phase: "accepted" });
  const recovered = yield* runRecoveryPhase({ ...continued, phase: "recovered" });
  const consumed = (yield* fs.readFileString(path.join(directory, "controlled-provider.ndjson")))
    .trim()
    .split("\n");
  yield* assert("context-recovery-retains-identities-and-prevents-duplicate-consumption", () => {
    NodeAssert.equal(
      new Set([unsent, pending, missing, accepted, recovered].map(({ pid }) => pid)).size,
      5,
    );
    NodeAssert.equal(unsent.deliveries.length, 1);
    NodeAssert.equal(unsent.deliveries[0]?.status, "unsent");
    NodeAssert.equal(unsent.deliveries[0]?.storedStatus, "unsent");
    const inFlight = pending.deliveries.find(({ messageId }) => messageId === consumedMessage)!;
    NodeAssert.equal(inFlight.status, "uncertain");
    NodeAssert.equal(inFlight.storedStatus, "pending");
    NodeAssert.deepStrictEqual(missing.deliveries, pending.deliveries);
    NodeAssert.deepStrictEqual(recovered.deliveries, accepted.deliveries);
    NodeAssert.ok(
      recovered.deliveries.some(
        (row) =>
          row.deliveryId === inFlight.deliveryId &&
          row.planDigest === inFlight.planDigest &&
          row.storedStatus === "pending",
      ),
    );
    NodeAssert.equal(recovered.deliveries.length, 3);
    NodeAssert.equal(recovered.deliveries.filter(({ status }) => status === "accepted").length, 1);
    NodeAssert.deepStrictEqual(consumed, [consumedMessage, unsentMessage]);
  });
  yield* Console.log(
    "Context process recovery passed: three SIGKILL boundaries, five fresh Node processes, emitted context artifacts and real SQLite/WAL. Known pre-dispatch refusal remained retryable; controlled provider consumption without acknowledgement remained uncertain; accepted settlement survived death before history consumption; missing code preserved records and replay guards; restored owner-scoped observation catch-up did not repeat provider effects. This is controlled acceptance evidence, not native-provider or live-model execution.",
  );
});

const recoveryChildCommand = Command.make(
  "recovery-child",
  {
    phase: Flag.Literals("phase", RecoveryPhase.literals),
    filename: Flag.String("database"),
    notesEntry: Flag.String("notes-entry"),
    policyEntry: Flag.String("policy-entry"),
    providerJournal: Flag.String("provider-journal"),
    finalizedPath: Flag.String("finalized-path"),
    cursor: Flag.String("cursor"),
  },
  runRecoveryChild,
);
const command = Command.make("check-feature-context-runtime", {}, () =>
  checkFeatureContextRuntime.pipe(Effect.andThen(checkContextProcessRecovery)),
).pipe(Command.withSubcommands([recoveryChildCommand]));
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
