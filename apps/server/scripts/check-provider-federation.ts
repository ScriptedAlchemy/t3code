#!/usr/bin/env node

// oxlint-disable effecttsgo/node-builtin-import -- Assertions compare saved account values in this executable artifact check.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  UsageDay,
  type OrchestrationV2ProviderThread,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import { PluginArtifactLock } from "@t3tools/plugin-api/artifacts";
import { ProviderPluginRelease, type ProviderOwnership } from "@t3tools/plugin-api/release";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  FIXTURE_PROVIDER_EVIDENCE_PREFIX,
  FixtureProviderEvidence,
} from "@t3tools/provider-fixture/conformance-evidence";
import {
  ConformanceDeliveryFault,
  DELIVERY_FAULT_JOURNAL,
  LOST_START_ACK,
} from "@t3tools/provider-fixture/conformance-faults";
import { fixtureRelease } from "@t3tools/provider-fixture/release";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { preparePluginArtifacts } from "../../../scripts/lib/plugin-artifact-staging.ts";
import * as ArtifactStore from "../src/plugins/ArtifactStore.ts";
import { serveFixtureArtifacts } from "../../../packages/provider-fixture/scripts/artifacts.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import { loadProviderPlugins } from "../src/plugins/providerPlugins.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import { BUILT_IN_DRIVERS } from "../src/provider/builtInDrivers.ts";
import { makeProviderInstanceRegistry } from "../src/provider/ProviderInstanceRegistry.ts";
import * as ServerSettingsModule from "../src/serverSettings.ts";

class ProviderFederationCheckError extends Schema.TaggedError<ProviderFederationCheckError>()(
  "ProviderFederationCheckError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const assert = (check: () => void, detail: string) =>
  Effect.try({
    try: check,
    catch: (cause) => new ProviderFederationCheckError({ detail, cause }),
  });

const instanceId = ProviderInstanceId.make("federation_fixture_work");
const driverKind = ProviderDriverKind.make("federationFixture");
const savedAccount: ProviderInstanceConfig = {
  driver: driverKind,
  displayName: "Fixture work",
  enabled: true,
  environment: [{ name: "FIXTURE_ACCOUNT", value: "work", sensitive: false }],
  config: {
    endpoint: "fixture://saved-endpoint",
    model: "saved-model",
    note: "Keep this account across plugin restarts.",
  },
};

const settingsLayer = (baseDir: string) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(Layer.fresh(ServerConfig.layerTest(process.cwd(), baseDir))),
  );

const isOpenSessionError = Schema.is(ProviderAdapter.ProviderAdapterOpenSessionError);
const isCapabilitiesError = Schema.is(ProviderAdapter.ProviderAdapterCapabilitiesError);
const isTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
const decodeDeliveryFault = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ConformanceDeliveryFault),
);
const decodeEvidence = Schema.decodeUnknownEffect(FixtureProviderEvidence);
const runtimePolicy = {
  runtimeMode: "approval-required",
  interactionMode: "default",
  cwd: "/fixture",
} as const;
const conformanceThreadId = ThreadId.make("fixture-conformance-thread");
const sessionInput = (providerInstanceId: ProviderInstanceId, session: string) => ({
  threadId: conformanceThreadId,
  providerSessionId: ProviderSessionId.make(session),
  modelSelection: { instanceId: providerInstanceId, model: "saved-model" },
  runtimePolicy,
});
const turnInput = (
  providerThread: OrchestrationV2ProviderThread,
  ordinal: number,
  text: string,
): ProviderAdapter.ProviderAdapterV2TurnInput => {
  const modelSelection = { instanceId: providerThread.providerInstanceId, model: "saved-model" };
  const now = providerThread.createdAt;
  const key = `${providerThread.providerInstanceId}:${providerThread.providerSessionId}:${ordinal}`;
  return {
    appThread: {
      id: conformanceThreadId,
      projectId: ProjectId.make("fixture-conformance-project"),
      title: "Fixture conformance",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: providerThread.providerInstanceId,
      modelSelection,
      runtimeMode: runtimePolicy.runtimeMode,
      interactionMode: runtimePolicy.interactionMode,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: conformanceThreadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    },
    threadId: conformanceThreadId,
    runId: RunId.make(`run:${key}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt:${key}`),
    rootNodeId: NodeId.make(`node:${key}`),
    providerThread,
    message: {
      messageId: MessageId.make(`message:${key}`),
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy,
    appContext: [
      { key: "fixture-note", text: `Context for ${key}.`, updatedAt: DateTime.formatIso(now) },
    ],
  };
};
const readUntil = (
  session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean,
) => Stream.runCollect(session.events.pipe(Stream.takeUntil(predicate)));
const evidenceFrom = Effect.fn("checkProviderFederation.evidence")(function* (
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
) {
  const message = events.find((event) => event.type === "message.updated")?.message;
  if (message === undefined || !message.text.startsWith(FIXTURE_PROVIDER_EVIDENCE_PREFIX))
    return yield* new ProviderFederationCheckError({
      detail: "The remote emitted no conformance evidence.",
    });
  yield* assert(() => {
    const item = events.find((event) => event.type === "turn_item.updated")?.turnItem;
    NodeAssert.equal(item?.type, "assistant_message");
    if (item?.type === "assistant_message") {
      NodeAssert.equal(item.messageId, message.id);
      NodeAssert.equal(item.text, message.text);
      NodeAssert.equal(item.streaming, false);
    }
    NodeAssert.equal(
      events.find((event) => event.type === "node.updated")?.node.id,
      message.nodeId,
    );
  }, "The remote did not emit matching assistant transcript records.");
  return yield* decodeEvidence(message.text.slice(FIXTURE_PROVIDER_EVIDENCE_PREFIX.length)).pipe(
    Effect.mapError(
      (cause) => new ProviderFederationCheckError({ detail: "Invalid remote evidence.", cause }),
    ),
  );
});
const assertTerminal = (
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
  turnId: ProviderTurnId,
  status: "completed" | "interrupted",
) =>
  assert(() => {
    const terminals = events.filter((event) => event.type === "turn.terminal");
    NodeAssert.equal(terminals.length, 1);
    NodeAssert.equal(terminals[0]?.providerTurnId, turnId);
    NodeAssert.equal(terminals[0]?.status, status);
    const settled = events.find(
      (event) => event.type === "provider_turn.updated" && event.providerTurn.status === status,
    );
    NodeAssert.equal(
      settled?.type === "provider_turn.updated" ? settled.providerTurn.id : undefined,
      turnId,
    );
  }, "The remote did not settle exactly the selected provider turn.");

const checkConformance = Effect.fn("checkProviderFederation.conformance")(function* (
  drivers: ReadonlyArray<
    Omit<typeof import("@t3tools/provider-fixture/server").FixtureDriver, "usage">
  >,
) {
  const otherInstanceId = ProviderInstanceId.make("federation_fixture_other");
  const referenceInstanceId = ProviderInstanceId.make("federation_fixture_reference");
  const nearMatchInstanceId = ProviderInstanceId.make("federation_fixture_near_match");
  const configured = (endpoint: string): ProviderInstanceConfig => ({
    ...savedAccount,
    config: { endpoint, model: "saved-model", note: "Deterministic conformance." },
  });
  const { registry } = yield* makeProviderInstanceRegistry<ProviderHost.ProviderHost>({
    drivers,
    configMap: {
      [instanceId]: configured("fixture://conformance"),
      [otherInstanceId]: configured("fixture://conformance"),
      [referenceInstanceId]: configured("fixture://reference"),
      [nearMatchInstanceId]: configured("fixture://conformance/"),
    },
  });
  const primary = yield* registry.getInstance(instanceId);
  const other = yield* registry.getInstance(otherInstanceId);
  if (primary === undefined || other === undefined)
    return yield* new ProviderFederationCheckError({
      detail: "The conformance instances are unavailable.",
    });
  for (const id of [referenceInstanceId, nearMatchInstanceId]) {
    const catalogOnly = yield* registry.getInstance(id);
    if (catalogOnly === undefined)
      return yield* new ProviderFederationCheckError({
        detail: "The catalog-only fixture is unavailable.",
      });
    const error = yield* catalogOnly.orchestrationAdapter
      .openSession(sessionInput(id, `catalog:${id}`))
      .pipe(Effect.flip);
    yield* assert(
      () => NodeAssert.ok(isOpenSessionError(error)),
      "A non-conformance endpoint unexpectedly opened a session.",
    );
  }
  const adapter = primary.orchestrationAdapter;
  const advertised = yield* adapter.getCapabilities();
  yield* assert(() => {
    NodeAssert.equal(advertised.turns.supportsActiveSteering, true);
    NodeAssert.equal(advertised.turns.supportsInterrupt, true);
    NodeAssert.equal(advertised.threads.canForkThread, false);
    NodeAssert.equal(advertised.threads.canRollbackThread, false);
    NodeAssert.equal(advertised.tools.supportsMcpTools, false);
  }, "The remote advertised capabilities outside its deterministic lifecycle.");
  const open = Effect.fn("checkProviderFederation.open")(function* (
    target: ProviderAdapter.ProviderAdapterV2["Service"],
    id: string,
  ) {
    const input = sessionInput(target.instanceId, id);
    const session = yield* target.openSession(input);
    const providerThread = yield* session.ensureThread(input);
    return { session, providerThread };
  });
  const first = yield* open(adapter, "fixture-session-one");
  const sibling = yield* open(adapter, "fixture-session-two");
  const separate = yield* open(other.orchestrationAdapter, "fixture-session-other");

  const ordinary = turnInput(
    first.providerThread,
    1,
    `Earlier context quotes [fixture:hold] and ${LOST_START_ACK}.\n\nUser message:\nComplete normally.`,
  );
  yield* first.session.startTurn(ordinary);
  const completed = yield* readUntil(first.session, (event) => event.type === "turn.terminal");
  const initial = yield* evidenceFrom(completed);
  const running = completed.find(
    (event) => event.type === "provider_turn.updated" && event.providerTurn.status === "running",
  );
  yield* assert(() => {
    NodeAssert.ok(running?.type === "provider_turn.updated");
    NodeAssert.deepStrictEqual(initial, {
      phase: "start",
      instanceId,
      sessionId: first.session.providerSessionId,
      threadId: ordinary.threadId,
      runId: ordinary.runId,
      providerTurnId: running.providerTurn.id,
      messageId: ordinary.message.messageId,
      messageText: ordinary.message.text,
      appContext: ordinary.appContext,
    });
  }, "The emitted adapter did not observe the original prompt and context on its running turn.");
  yield* assertTerminal(completed, initial.providerTurnId, "completed");

  const held = turnInput(first.providerThread, 2, "Wait for steering. [fixture:hold]");
  const siblingTurn = turnInput(sibling.providerThread, 1, "Independent session. [fixture:hold]");
  const separateTurn = turnInput(separate.providerThread, 1, "Independent account. [fixture:hold]");
  const heldEvidence = [];
  const nativeTurns = new Map<ProviderTurnId, string>();
  for (const [opened, turn] of [
    [first, held],
    [sibling, siblingTurn],
    [separate, separateTurn],
  ] as const) {
    yield* opened.session.startTurn(turn);
    const started = yield* readUntil(opened.session, (event) => event.type === "message.updated");
    const evidence = yield* evidenceFrom(started);
    heldEvidence.push(evidence);
    const running = started.find((event) => event.type === "provider_turn.updated")?.providerTurn;
    const nativeTurnId = running?.nativeTurnRef?.nativeId;
    if (running === undefined || nativeTurnId == null)
      return yield* new ProviderFederationCheckError({
        detail: "The running fixture turn omitted its native identity.",
      });
    nativeTurns.set(running.id, nativeTurnId);
    yield* assert(() => {
      NodeAssert.equal(evidence.sessionId, opened.session.providerSessionId);
      NodeAssert.equal(evidence.instanceId, opened.session.instanceId);
      NodeAssert.equal(evidence.runId, turn.runId);
      NodeAssert.equal(
        started.some((event) => event.type === "turn.terminal"),
        false,
      );
    }, "Conformance sessions or accounts shared execution state.");
  }
  const [heldReply, siblingReply, separateReply] = heldEvidence;
  if (heldReply === undefined || siblingReply === undefined || separateReply === undefined)
    return yield* new ProviderFederationCheckError({ detail: "A held turn produced no evidence." });
  const steer = (text: string, suffix: string): ProviderAdapter.ProviderAdapterV2SteerInput => ({
    threadId: held.threadId,
    runId: held.runId,
    providerThread: first.providerThread,
    providerTurnId: heldReply.providerTurnId,
    message: { ...held.message, messageId: MessageId.make(`steer:${suffix}`), text },
    appContext: [{ key: "fixture-note", text: `Updated context: ${suffix}.` }],
  });
  const busy = yield* first.session
    .startTurn(turnInput(first.providerThread, 3, "Must not start."))
    .pipe(Effect.flip);
  const wrongRun = yield* first.session
    .steerTurn({ ...steer("Must not steer.", "wrong"), runId: ordinary.runId })
    .pipe(Effect.flip);
  const crossSession = yield* sibling.session
    .interruptTurn({
      providerThread: first.providerThread,
      providerTurnId: heldReply.providerTurnId,
    })
    .pipe(Effect.flip);
  const crossInstance = yield* separate.session
    .readThreadSnapshot({ providerThread: first.providerThread })
    .pipe(Effect.flip);
  yield* assert(() => {
    NodeAssert.equal(busy._tag, "ProviderAdapterTurnStartError");
    NodeAssert.equal(wrongRun._tag, "ProviderAdapterSteerDeclinedError");
    NodeAssert.equal(crossSession._tag, "ProviderAdapterInterruptError");
    NodeAssert.equal(crossInstance._tag, "ProviderAdapterReadThreadSnapshotError");
  }, "A busy, stale, or foreign session operation was accepted.");

  const continued = steer(
    "Earlier context quotes [fixture:complete].\n\nUser message:\nKeep waiting.",
    "continue",
  );
  yield* first.session.steerTurn(continued);
  const steered = yield* readUntil(first.session, (event) => event.type === "steer.updated");
  const steerEvidence = yield* evidenceFrom(steered);
  const activeSnapshot = yield* first.session.readThreadSnapshot(first);
  yield* assert(() => {
    NodeAssert.equal(steerEvidence.phase, "steer");
    NodeAssert.equal(steerEvidence.messageText, continued.message.text);
    NodeAssert.deepStrictEqual(steerEvidence.appContext, continued.appContext);
    NodeAssert.equal(steerEvidence.runId, held.runId);
    NodeAssert.equal(steerEvidence.providerTurnId, heldReply.providerTurnId);
    NodeAssert.equal(
      steered.some((event) => event.type === "turn.terminal"),
      false,
    );
    NodeAssert.equal(activeSnapshot.providerThread.status, "active");
    NodeAssert.deepStrictEqual(
      activeSnapshot.messages
        .filter((message) => message.role === "user")
        .map((message) => message.text),
      [ordinary.message.text, held.message.text, continued.message.text],
    );
  }, "Steering changed execution identity, lost context, or completed from a quoted control.");
  const finish = steer("Finish this turn. [fixture:complete]", "complete");
  yield* first.session.steerTurn(finish);
  const steeredEnd = yield* readUntil(first.session, (event) => event.type === "turn.terminal");
  yield* assertTerminal(steeredEnd, heldReply.providerTurnId, "completed");
  const last = turnInput(first.providerThread, 3, "Stop this new turn. [fixture:hold]");
  yield* first.session.startTurn(last);
  const lastEvidence = yield* evidenceFrom(
    yield* readUntil(first.session, (event) => event.type === "message.updated"),
  );
  const stale = yield* first.session
    .interruptTurn({
      providerThread: first.providerThread,
      providerTurnId: heldReply.providerTurnId,
    })
    .pipe(Effect.flip);
  yield* assert(
    () => NodeAssert.equal(stale._tag, "ProviderAdapterInterruptError"),
    "A stale Stop retargeted a newer turn.",
  );
  yield* first.session.interruptTurn({
    providerThread: first.providerThread,
    providerTurnId: lastEvidence.providerTurnId,
  });
  yield* assertTerminal(
    yield* readUntil(first.session, (event) => event.type === "turn.terminal"),
    lastEvidence.providerTurnId,
    "interrupted",
  );
  yield* sibling.session.interruptTurn({
    providerThread: sibling.providerThread,
    providerTurnId: siblingReply.providerTurnId,
  });
  yield* assertTerminal(
    yield* readUntil(sibling.session, (event) => event.type === "turn.terminal"),
    siblingReply.providerTurnId,
    "interrupted",
  );

  const nativeThreadId = separate.providerThread.nativeThreadRef?.nativeId;
  const exactInterrupt = separate.session.exactInterrupt;
  if (exactInterrupt === undefined || nativeThreadId == null)
    return yield* new ProviderFederationCheckError({
      detail: "The fixture omitted precise interruption.",
    });
  const nativeTurnId = nativeTurns.get(separateReply.providerTurnId);
  if (nativeTurnId === undefined)
    return yield* new ProviderFederationCheckError({
      detail: "The fixture omitted its native turn identity.",
    });
  const exact = {
    threadId: separateTurn.threadId,
    runId: separateTurn.runId,
    attemptId: separateTurn.attemptId,
    providerThread: separate.providerThread,
    providerTurnId: separateReply.providerTurnId,
    nativeThreadId,
    nativeTurnId,
    isCurrent: Effect.succeed(false),
  };
  const canInterrupt = yield* exactInterrupt.canInterrupt(exact);
  const lostAuthority = yield* exactInterrupt.interrupt(exact);
  const precise = yield* exactInterrupt.interrupt({
    ...exact,
    isCurrent: Effect.succeed(true),
  });
  yield* assert(() => {
    NodeAssert.equal(canInterrupt, true);
    NodeAssert.equal(lostAuthority, "stale");
    NodeAssert.equal(precise, "interrupted");
  }, "Precise interruption did not honor the current-execution guard.");
  yield* assertTerminal(
    yield* readUntil(separate.session, (event) => event.type === "turn.terminal"),
    separateReply.providerTurnId,
    "interrupted",
  );

  const rollback = yield* first.session
    .rollbackThread({
      providerThread: first.providerThread,
      target: {
        type: "thread_start",
        checkpointId: CheckpointId.make("fixture-checkpoint"),
        appRunOrdinal: 0,
      },
      providerThreadTurns: [],
    })
    .pipe(Effect.flip);
  const fork = yield* first.session
    .forkThread({
      sourceProviderThread: first.providerThread,
      targetThreadId: ThreadId.make("fixture-fork"),
    })
    .pipe(Effect.flip);
  const response = yield* first.session
    .respondToRuntimeRequest({ requestId: RuntimeRequestId.make("fixture-request") })
    .pipe(Effect.flip);
  const snapshot = yield* first.session.readThreadSnapshot(first);
  const ended = yield* adapter
    .openSession(sessionInput(instanceId, "fixture-closed"))
    .pipe(Effect.scoped);
  const closed = yield* ended
    .ensureThread(sessionInput(instanceId, "fixture-closed"))
    .pipe(Effect.flip);
  const closedEvents = yield* Effect.exit(Stream.runCollect(ended.events));
  yield* assert(() => {
    NodeAssert.equal(rollback._tag, "ProviderAdapterRollbackThreadError");
    NodeAssert.equal(fork._tag, "ProviderAdapterForkThreadError");
    NodeAssert.equal(response._tag, "ProviderAdapterRuntimeRequestResponseError");
    NodeAssert.equal(snapshot.providerThread.status, "idle");
    NodeAssert.deepStrictEqual(
      snapshot.messages.filter((message) => message.role === "user").map((message) => message.text),
      [
        ordinary.message.text,
        held.message.text,
        continued.message.text,
        finish.message.text,
        last.message.text,
      ],
    );
    NodeAssert.equal(closed._tag, "ProviderAdapterSessionStoppedError");
    NodeAssert.ok(Exit.isFailure(closedEvents) && Cause.hasInterruptsOnly(closedEvents.cause));
    NodeAssert.equal(first.session.canResumeAfterRestart, false);
  }, "Unsupported operations or scope closure changed the fixture's lifecycle contract.");

  const lost = yield* open(adapter, "fixture-session-lost-ack");
  const consumed = turnInput(
    lost.providerThread,
    1,
    `Required context: preserve the exact request.\n\nUser message:\n${LOST_START_ACK}`,
  );
  const ambiguous = yield* lost.session.startTurn(consumed).pipe(Effect.flip);
  const nativeSnapshot = yield* lost.session.readThreadSnapshot(lost);
  const host = yield* ProviderHost.ProviderHost;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const journal = yield* fs.readFileString(path.join(host.paths.stateDir, DELIVERY_FAULT_JOURNAL));
  const records = yield* Effect.forEach(journal.split("\n").filter(Boolean), (line) =>
    decodeDeliveryFault(line),
  );
  const delivery = records.filter((record) => record.sessionId === lost.session.providerSessionId);
  const accepted = delivery.find((record) => record.stage === "accepted");
  if (accepted?.providerTurnId === undefined)
    return yield* new ProviderFederationCheckError({
      detail: "The consumed input omitted its native turn identity.",
    });
  yield* assert(() => {
    NodeAssert.ok(isTurnStartError(ambiguous));
    if (isTurnStartError(ambiguous)) NodeAssert.notEqual(ambiguous.refusedBeforePrompt, true);
    NodeAssert.deepStrictEqual(
      nativeSnapshot.messages
        .filter((message) => message.role === "user")
        .map(({ id, text }) => ({ id, text })),
      [{ id: consumed.message.messageId, text: consumed.message.text }],
    );
    NodeAssert.equal(nativeSnapshot.providerThread.status, "active");
    NodeAssert.deepStrictEqual(delivery, [
      {
        stage: "attempted",
        instanceId,
        sessionId: lost.session.providerSessionId,
        threadId: consumed.threadId,
        runId: consumed.runId,
        attemptId: consumed.attemptId,
        providerThreadId: lost.providerThread.id,
        messageId: consumed.message.messageId,
        messageText: consumed.message.text,
        appContext: consumed.appContext,
      },
      {
        stage: "accepted",
        instanceId,
        sessionId: lost.session.providerSessionId,
        threadId: consumed.threadId,
        runId: consumed.runId,
        attemptId: consumed.attemptId,
        providerThreadId: lost.providerThread.id,
        providerTurnId: accepted.providerTurnId,
        messageId: consumed.message.messageId,
        messageText: consumed.message.text,
        appContext: consumed.appContext,
      },
    ]);
  }, "The lost acknowledgement did not follow exactly one consumed native input.");
  yield* lost.session.interruptTurn({
    providerThread: lost.providerThread,
    providerTurnId: accepted.providerTurnId,
  });
  const drained = yield* readUntil(lost.session, (event) => event.type === "turn.terminal");
  yield* assertTerminal(drained, accepted.providerTurnId, "interrupted");
  yield* assert(() => {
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
  }, "The consumed turn leaked an acceptance frame before its explicit interruption.");
  yield* Console.log(
    "Independent provider: sessions, exact context, steering, Stop, isolation, and consumed-input acknowledgement loss verified.",
  );
});

const checkRestart = Effect.fn("checkProviderFederation.restart")(function* (input: {
  readonly release: ProviderPluginRelease;
  readonly enabled: boolean;
  readonly available: boolean;
  readonly save: boolean;
  readonly owners: ReadonlyArray<ProviderOwnership>;
}) {
  const catalog = yield* loadProviderPlugins(
    { format: 1, plugins: [{ enabled: input.enabled, release: input.release }] },
    undefined,
    input.owners,
  );
  const settings = yield* ServerSettingsModule.ServerSettingsService;
  if (input.save) {
    yield* settings.updateProviderInstance({
      operation: "create",
      instanceId,
      instance: savedAccount,
    });
  }
  // A fresh settings service reads the previous process's file. An unrelated write while the
  // plugin is disabled or missing must retain the unknown provider's complete account.
  const loadedSettings = yield* settings.getSettings;
  yield* assert(
    () => NodeAssert.deepStrictEqual(loadedSettings.providerInstances[instanceId], savedAccount),
    "Restart changed the saved provider account or its instance ID.",
  );
  yield* settings.updateSettings({ responseStreamingMode: "paragraph" });
  const afterWrite = yield* settings.getSettings;
  yield* assert(
    () => NodeAssert.deepStrictEqual(afterWrite.providerInstances[instanceId], savedAccount),
    "Saving settings discarded an unavailable provider's configuration.",
  );

  // The catalog erases each contribution's service requirements. After validating the fixture
  // identity, check that it has no usage reader before narrowing its creation context. The
  // implementation remains loaded only from the artifact, not linked into this checker.
  const drivers = yield* Effect.forEach(
    catalog.drivers.filter((driver) => driver.driverKind === driverKind),
    ({ usage, ...driver }) =>
      assert(
        () => NodeAssert.equal(usage, undefined),
        "The fixture unexpectedly contributed a usage reader.",
      ).pipe(
        Effect.as(
          driver as Omit<typeof import("@t3tools/provider-fixture/server").FixtureDriver, "usage">,
        ),
      ),
  );
  const { registry } = yield* makeProviderInstanceRegistry<ProviderHost.ProviderHost>({
    drivers,
    configMap: afterWrite.providerInstances,
  });
  const instance = yield* registry.getInstance(instanceId);
  const unavailable = yield* registry.listUnavailable;
  yield* assert(() => {
    NodeAssert.equal(catalog.providerPlugins[0]?.available, input.available);
    NodeAssert.equal(drivers.length, input.available ? 1 : 0);
    NodeAssert.equal(instance !== undefined, input.available);
    NodeAssert.equal(unavailable.length, input.available ? 0 : 1);
    if (!input.available) {
      NodeAssert.equal(unavailable[0]?.instanceId, instanceId);
      NodeAssert.equal(unavailable[0]?.driver, driverKind);
      NodeAssert.equal(unavailable[0]?.availability, "unavailable");
      NodeAssert.equal(unavailable[0]?.enabled, false);
    }
  }, "The registry did not preserve the selected provider's availability and identity.");
  if (instance !== undefined) {
    const snapshot = yield* instance.snapshot.getSnapshot;
    const maintenance = yield* instance.snapshot.resolveMaintenance({ fresh: true });
    const host = yield* ProviderHost.ProviderHost;
    yield* assert(() => {
      NodeAssert.equal(snapshot.models[0]?.slug, "saved-model");
      NodeAssert.equal(snapshot.displayName, savedAccount.displayName);
      NodeAssert.equal(maintenance.latestVersionCacheKey, host.paths.baseDir);
    }, "The real remote did not consume the restored settings and the host's ProviderHost service.");
    const unsupported = yield* instance.orchestrationAdapter.getCapabilities().pipe(Effect.flip);
    yield* assert(
      () => NodeAssert.ok(isCapabilitiesError(unsupported)),
      "The saved catalog-only account unexpectedly acquired session capabilities.",
    );
  }
  if (input.save) yield* checkConformance(drivers);
  return catalog.owners;
});

const checkUsage = Effect.fn("checkProviderFederation.usage")(function* (
  release: ProviderPluginRelease,
  baseDir: string,
) {
  const [
    UsageService,
    ProviderDriverCatalog,
    HostProcess,
    HttpClient,
    HttpClientResponse,
    AntigravityUsage,
    { MuseUsageHome },
    CodexUsageHistory,
    CursorUsageAccounts,
    CursorAccountReader,
  ] = yield* Effect.promise(() =>
    Promise.all([
      import("../src/usage/UsageService.ts"),
      import("../src/provider/ProviderDriverCatalog.ts"),
      import("@t3tools/shared/HostProcess"),
      import("effect/http/HttpClient"),
      import("effect/http/HttpClientResponse"),
      import("../src/provider/Drivers/AntigravityUsage.ts"),
      import("@t3tools/provider-muse/server"),
      import("../src/usage/CodexUsageHistory.ts"),
      import("@t3tools/provider-cursor/server/CursorUsageAccounts"),
      import("@t3tools/provider-cursor/server/CursorAccountReader"),
    ]),
  );
  const catalog = yield* loadProviderPlugins({
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  yield* assert(
    () => NodeAssert.equal(catalog.providerPlugins[0]?.available, true),
    "The independently emitted usage provider was unavailable.",
  );
  const account: ProviderInstanceConfig = {
    ...savedAccount,
    usageAccess: "allowed",
    config: { endpoint: "fixture://usage", model: "fixture-model", note: "" },
  };
  yield* Effect.gen(function* () {
    const settings = yield* ServerSettingsModule.ServerSettingsService;
    yield* settings.updateProviderInstance({ operation: "create", instanceId, instance: account });
    const service = yield* UsageService.make;
    const now = yield* DateTime.now;
    const window = {
      timeZone: "UTC",
      sinceDay: UsageDay.make(DateTime.formatIso(DateTime.subtract(now, { days: 1 })).slice(0, 10)),
      untilDay: UsageDay.make(DateTime.formatIso(DateTime.add(now, { days: 1 })).slice(0, 10)),
    };
    const provider = "t3/reference-provider/usage";
    const summary = yield* service.readSummary(window);
    yield* assert(() => {
      const buckets = summary.buckets.filter((bucket) => bucket.provider === provider);
      NodeAssert.equal(buckets.length, 1);
      NodeAssert.equal(buckets[0]?.costUsd, 0.25);
      const totals = buckets[0]!.totals;
      NodeAssert.equal(
        totals.uncachedInputTokens +
          totals.cachedInputTokens +
          totals.cacheCreationTokens +
          totals.outputTokens,
        200,
      );
      NodeAssert.deepStrictEqual(
        summary.providers?.find((entry) => entry.provider === provider),
        {
          provider,
          driverKind,
          displayName: "Federated usage fixture",
        },
      );
      NodeAssert.equal(
        summary.sources.filter((source) => source.fingerprint.provider === provider).length,
        1,
      );
    }, "The emitted provider did not contribute its independent usage identity, descriptor and totals.");
    yield* settings.updateSettings({
      providerInstances: { [instanceId]: { ...account, usageAccess: "denied" } },
    });
    const denied = yield* service.readSummary(window);
    yield* assert(() => {
      NodeAssert.equal(
        denied.buckets.some((bucket) => bucket.provider === provider),
        false,
      );
      NodeAssert.equal(
        denied.sources.some((source) => source.fingerprint.provider === provider),
        false,
      );
    }, "Withdrawing usage access did not remove the emitted provider's data.");
    yield* service.awaitPersisted;
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        AntigravityUsage.layer,
        MuseUsageHome.layer,
        CodexUsageHistory.layer,
        CursorUsageAccounts.layer.pipe(Layer.provide(CursorAccountReader.layer)),
      ).pipe(
        Layer.provideMerge(Layer.succeed(ProviderDriverCatalog.ProviderDriverCatalog, catalog)),
        Layer.provideMerge(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
            ),
          ),
        ),
        Layer.provideMerge(settingsLayer(baseDir)),
        Layer.provideMerge(Layer.succeed(HostProcess.Environment, { HOME: baseDir })),
        Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, baseDir)),
      ),
    ),
    Effect.scoped,
  );
  yield* Console.log(
    "Independent provider usage: emitted identity, descriptor, $0.25/200 tokens and access withdrawal verified.",
  );
});

export const checkProviderFederation = Effect.gen(function* () {
  yield* assert(
    () =>
      NodeAssert.equal(
        BUILT_IN_DRIVERS.some((driver) => driver.driverKind === driverKind),
        false,
      ),
    "The fixture must introduce a driver that is absent from the built-in catalog.",
  );
  const artifact = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => serveFixtureArtifacts(),
      catch: (cause) =>
        new ProviderFederationCheckError({ detail: "Cannot serve the built fixture.", cause }),
    }),
    (server) => Effect.promise(server.close),
  );
  const fileSystem = yield* FileSystem.FileSystem;
  const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fixture-account-" });
  const release = fixtureRelease(artifact.entry, "/federation/fixture/mf-manifest.json");
  let owners: ReadonlyArray<ProviderOwnership> = [];
  const phases = [
    { name: "selected", enabled: true, available: true, save: true, release },
    { name: "disabled", enabled: false, available: false, save: false, release },
    {
      name: "missing",
      enabled: true,
      available: false,
      save: false,
      release: {
        ...release,
        artifacts: {
          ...release.artifacts,
          node: { ...release.artifacts.node, entry: new URL("missing.json", artifact.entry).href },
        },
      },
    },
    {
      name: "node-v2",
      enabled: true,
      available: true,
      save: false,
      release: {
        ...release,
        releaseId: "fixture-v2",
        artifacts: {
          ...release.artifacts,
          node: { ...release.artifacts.node, expose: "./provider-v2" },
        },
      },
    },
    { name: "restored", enabled: true, available: true, save: false, release },
  ];
  for (const phase of phases) {
    owners = yield* checkRestart({ ...phase, owners }).pipe(
      Effect.provide(Layer.fresh(settingsLayer(baseDir))),
      Effect.scoped,
    );
    yield* Console.log(`Independent provider: ${phase.name}; saved account retained.`);
  }
  const { fixturePreparationRelease, fixtureUsageRelease } = yield* Effect.promise(
    () => import("@t3tools/provider-fixture/release"),
  );
  yield* checkUsage(
    fixtureUsageRelease(artifact.entry, "/federation/fixture/mf-manifest.json"),
    NodePath.join(baseDir, "usage"),
  );
  const preparationArtifact = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => serveFixtureArtifacts(0, "preparation"),
      catch: (cause) =>
        new ProviderFederationCheckError({
          detail: "Cannot serve the preparation fixture.",
          cause,
        }),
    }),
    (server) => Effect.promise(server.close),
  );
  const preparation = fixturePreparationRelease(
    preparationArtifact.entry,
    "/federation/fixture/preparation/mf-manifest.json",
  );
  const prepared = yield* loadProviderPlugins({
    format: 1,
    plugins: [
      { enabled: true, release },
      { enabled: true, release: preparation },
    ],
  });
  const preparedDriver = prepared.drivers.find((driver) => driver.driverKind === driverKind)!;
  // The emitted fixture and preparation declare only the public ProviderHost requirement.
  const { registry } = yield* makeProviderInstanceRegistry<ProviderHost.ProviderHost>({
    drivers: [
      preparedDriver as Omit<
        typeof import("@t3tools/provider-fixture/server").FixtureDriver,
        "usage"
      >,
    ],
    configMap: { [instanceId]: savedAccount },
  });
  const preparedInstance = yield* registry.getInstance(instanceId);
  if (preparedInstance === undefined)
    return yield* new ProviderFederationCheckError({ detail: "Prepared fixture was unavailable." });
  const preparedSnapshot = yield* preparedInstance.snapshot.getSnapshot;
  yield* assert(() => {
    NodeAssert.equal(preparedSnapshot.models[0]?.slug, "prepared-saved-model");
    NodeAssert.match(
      preparedInstance.continuationIdentity.continuationKey,
      /:preparation:[a-f0-9]{64}$/,
    );
    NodeAssert.deepStrictEqual(savedAccount.config, {
      endpoint: "fixture://saved-endpoint",
      model: "saved-model",
      note: "Keep this account across plugin restarts.",
    });
    NodeAssert.deepStrictEqual(prepared.providerPlugins[1]?.driverKinds, []);
  }, "Independent preparation did not customize the existing instance without altering its saved account.");
  yield* Console.log(
    "Independent provider preparation: declared configuration, shared host access and continuation identity verified.",
  );
});

const decodeInstalledRelease = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ release: ProviderPluginRelease, lock: PluginArtifactLock }),
  ),
);

// CI invokes each matrix cell in a fresh process from the selected host checkout.
if (import.meta.main && process.argv[2] === "--prepare-release") {
  const [, , , store, producer, version, descriptor] = process.argv;
  if (!store || !producer || !descriptor || (version !== "v1" && version !== "v2"))
    throw new Error("Expected store, producer directory, v1 or v2, and descriptor output.");
  const release = fixtureRelease(
    "http://127.0.0.1:1/unavailable/mf-manifest.json",
    "/unavailable/mf-manifest.json",
  );
  const v2 = version === "v2";
  const prepared = await preparePluginArtifacts({
    release: v2
      ? {
          ...release,
          releaseId: "fixture-v2",
          artifacts: {
            node: { ...release.artifacts.node, expose: "./provider-v2" },
            web: { ...release.artifacts.web, expose: "./provider-v2" },
          },
        }
      : release,
    files: producer,
    store,
    platforms: ["linux", "darwin", "win32"],
    architectures: ["x64", "arm64"],
    targets: { node: "node/mf-manifest.json", web: "web/mf-manifest.json" },
  });
  await NodeFSP.writeFile(descriptor, JSON.stringify(prepared), { flag: "wx" });
} else if (import.meta.main) {
  const check = Effect.gen(function* () {
    if (process.argv[2] !== "--installed-account") return yield* checkProviderFederation;
    const [, , , baseDir, descriptor, mode] = process.argv;
    if (!baseDir || !descriptor || (mode !== "create" && mode !== "reopen"))
      return yield* new ProviderFederationCheckError({
        detail: "Expected account directory, descriptor and create/reopen.",
      });
    const fs = yield* FileSystem.FileSystem;
    const { release, lock } = yield* decodeInstalledRelease(yield* fs.readFileString(descriptor));
    yield* checkRestart({
      release,
      enabled: true,
      available: true,
      save: mode === "create",
      owners: [],
    }).pipe(
      Effect.provide(
        Layer.merge(
          settingsLayer(baseDir),
          ArtifactStore.layerFromLock(NodePath.join(baseDir, "store"), lock),
        ),
      ),
      Effect.scoped,
    );
    yield* Console.log(`Verified saved account on installed release ${release.releaseId}.`);
  });
  check.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        TestProviderHost.layer({ runBackgroundWork: false }),
        SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
    NodeRuntime.runMain,
  );
}
