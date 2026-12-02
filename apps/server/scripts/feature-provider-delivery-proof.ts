import * as NodeAssert from "node:assert/strict";

import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  type PluginOperationScope,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  ConformanceDeliveryFault,
  DELIVERY_FAULT_JOURNAL,
  LOST_START_ACK,
} from "@t3tools/provider-fixture/conformance-faults";
import { fixtureRelease } from "@t3tools/provider-fixture/release";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { serveFixtureArtifacts } from "../../../packages/provider-fixture/scripts/artifacts.ts";
import * as ContextCoordinator from "../src/plugins/ContextCoordinator.ts";
import * as ContextDeliveryStore from "../src/plugins/ContextDeliveryStore.ts";
import { loadProviderPlugins } from "../src/plugins/providerPlugins.ts";
import { makeProviderInstanceRegistry } from "../src/provider/ProviderInstanceRegistry.ts";

class ProviderContextProofError extends Schema.TaggedError<ProviderContextProofError>()(
  "ProviderContextProofError",
  { stage: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new ProviderContextProofError({ stage, cause }) });
const decodeFault = Schema.decodeUnknownEffect(Schema.fromJsonString(ConformanceDeliveryFault));

export const checkConsumedProviderContext = Effect.fn("ProviderContextProof.check")(
  function* (scope: PluginOperationScope) {
    const artifact = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => serveFixtureArtifacts(),
        catch: (cause) => new ProviderContextProofError({ stage: "provider artifact", cause }),
      }),
      (server) => Effect.promise(server.close),
    );
    const release = fixtureRelease(artifact.entry, "/federation/fixture/mf-manifest.json");
    const catalog = yield* loadProviderPlugins({
      format: 1,
      plugins: [{ enabled: true, release }],
    });
    const admitted = catalog.drivers.find((driver) => driver.driverKind === "federationFixture");
    if (admitted === undefined || admitted.usage !== undefined)
      return yield* new ProviderContextProofError({ stage: "provider admission" });
    // The fixture is validated by the host loader; its creation context only needs ProviderHost.
    const driver = admitted as Omit<
      typeof import("@t3tools/provider-fixture/server").FixtureDriver,
      "usage"
    >;
    const instanceId = ProviderInstanceId.make("context-delivery-fixture");
    const modelSelection = { instanceId, model: "saved-model" };
    const { registry } = yield* makeProviderInstanceRegistry<ProviderHost.ProviderHost>({
      drivers: [driver],
      configMap: {
        [instanceId]: {
          driver: driver.driverKind,
          enabled: true,
          environment: [],
          config: { endpoint: "fixture://conformance", model: "saved-model", note: "" },
        },
      },
    });
    const instance = yield* registry.getInstance(instanceId);
    if (instance === undefined)
      return yield* new ProviderContextProofError({ stage: "provider instance" });
    const host = yield* ProviderHost.ProviderHost;
    const runtimePolicy = {
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: host.paths.baseDir,
    } as const;
    const opened = {
      threadId: scope.threadId,
      providerSessionId: ProviderSessionId.make("context-delivery-session"),
      modelSelection,
      runtimePolicy,
    };
    const session = yield* instance.orchestrationAdapter.openSession(opened);
    const providerThread = yield* session.ensureThread(opened);
    const now = providerThread.createdAt;
    const runId = RunId.make("context-delivery-native-run");
    const attemptId = RunAttemptId.make("context-delivery-native-attempt");
    const messageId = MessageId.make("context-delivery-native-message");
    const rawText = `Review this exact request. ${LOST_START_ACK}`;
    const input: ProviderAdapter.ProviderAdapterV2TurnInput = {
      appThread: {
        id: scope.threadId,
        projectId: scope.projectId,
        title: "Context delivery fault",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: runtimePolicy.runtimeMode,
        interactionMode: runtimePolicy.interactionMode,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: scope.threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
      },
      threadId: scope.threadId,
      runId,
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId,
      rootNodeId: NodeId.make("context-delivery-native-root"),
      providerThread,
      message: {
        messageId,
        text: rawText,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
      modelSelection,
      runtimePolicy,
    };
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
    const request: ContextCoordinator.ContextDeliveryInput = {
      turn: {
        projectId: scope.projectId,
        threadId: scope.threadId,
        runId,
        attemptId,
        messageId,
        providerThreadId: providerThread.id,
        ...(providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { nativeThreadId: providerThread.nativeThreadRef.nativeId }),
        phase: "start",
        text: rawText,
      },
      budgetBytes: 8_192,
      isCurrent: Effect.succeed(true),
    };
    let sends = 0;
    const send = (context: string) =>
      Effect.suspend(() => {
        sends += 1;
        return session.startTurn({
          ...input,
          message: { ...input.message, text: `${context}\n\nUser message:\n${rawText}` },
        });
      });
    const classify = (error: ProviderAdapter.ProviderAdapterV2Error) =>
      error._tag === "ProviderAdapterTurnStartError" && error.refusedBeforePrompt === true
        ? ("unsent" as const)
        : ("uncertain" as const);
    const failure = yield* coordinator.deliver(request, send, classify).pipe(Effect.flip);
    const native = yield* session.readThreadSnapshot({ providerThread });
    const before = yield* deliveries.read(scope);
    const receipt = before.find((value) => value.request.messageId === messageId);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const readJournal = Effect.fn("ProviderContextProof.readJournal")(function* () {
      const contents = yield* fs.readFileString(
        path.join(host.paths.stateDir, DELIVERY_FAULT_JOURNAL),
      );
      return yield* Effect.forEach(contents.split("\n").filter(Boolean), (line) =>
        decodeFault(line),
      );
    });
    const journal = yield* readJournal();
    const accepted = journal.find((value) => value.stage === "accepted");
    if (accepted?.providerTurnId === undefined || receipt === undefined)
      return yield* new ProviderContextProofError({ stage: "consumed input checkpoint" });
    const replay = yield* coordinator.deliver(request, send, classify).pipe(Effect.flip);
    const retained = yield* deliveries.read(scope);
    const afterJournal = yield* readJournal();
    yield* assert("consumed input remains uncertain and cannot be replayed", () => {
      NodeAssert.equal(failure._tag, "ProviderAdapterTurnStartError");
      if (failure._tag === "ProviderAdapterTurnStartError")
        NodeAssert.notEqual(failure.refusedBeforePrompt, true);
      NodeAssert.equal(replay._tag, "ContextDeliveryError");
      if (replay._tag === "ContextDeliveryError") NodeAssert.equal(replay.reason, "uncertain");
      NodeAssert.equal(sends, 1);
      NodeAssert.equal(receipt.status, "uncertain");
      NodeAssert.equal(receipt.request.text, rawText);
      NodeAssert.equal(receipt.request.nativeThreadId, providerThread.nativeThreadRef?.nativeId);
      NodeAssert.deepStrictEqual(receipt.request.scope, scope);
      NodeAssert.deepStrictEqual(retained, before);
      NodeAssert.deepStrictEqual(
        journal.map(({ stage }) => stage),
        ["attempted", "accepted"],
      );
      NodeAssert.deepStrictEqual(afterJournal, journal);
      NodeAssert.equal(accepted.sessionId, opened.providerSessionId);
      NodeAssert.equal(accepted.instanceId, instanceId);
      NodeAssert.equal(accepted.threadId, scope.threadId);
      NodeAssert.equal(accepted.runId, runId);
      NodeAssert.equal(accepted.attemptId, attemptId);
      NodeAssert.equal(accepted.messageId, messageId);
      NodeAssert.equal(accepted.providerThreadId, providerThread.id);
      NodeAssert.deepStrictEqual(
        native.messages
          .filter((message) => message.role === "user")
          .map(({ id, text }) => ({ id, text })),
        [{ id: messageId, text: accepted.messageText }],
      );
      NodeAssert.ok(accepted.messageText.endsWith(`\n\nUser message:\n${rawText}`));
      const policy = "[Plugin context: t3/context-policy-fixture/policy/policy]";
      const note = "[Plugin context: t3/context-notes-fixture/notes/note]";
      NodeAssert.equal(accepted.messageText.split(policy).length - 1, 1);
      NodeAssert.equal(accepted.messageText.split(note).length - 1, 1);
      NodeAssert.ok(accepted.messageText.indexOf(policy) < accepted.messageText.indexOf(note));
      NodeAssert.equal(session.canResumeAfterRestart, false);
    });
    yield* session.interruptTurn({ providerThread, providerTurnId: accepted.providerTurnId });
    const drained = yield* Stream.runCollect(
      session.events.pipe(Stream.takeUntil((event) => event.type === "turn.terminal")),
    );
    yield* assert("no acceptance frames before controlled terminal", () => {
      NodeAssert.deepStrictEqual(
        drained.map((event) => event.type),
        ["provider_turn.updated", "provider_thread.updated", "turn.terminal"],
      );
      NodeAssert.ok(
        drained.every(
          (event) =>
            event.type !== "provider_turn.updated" || event.providerTurn.status === "interrupted",
        ),
      );
    });
  },
  Effect.provide(
    Layer.mergeAll(
      TestProviderHost.layer({ runBackgroundWork: false }),
      SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
    ),
  ),
);
