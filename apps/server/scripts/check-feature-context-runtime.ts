#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  ContextHandoffId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ContextHandoff } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { FeatureContextInvocation } from "@t3tools/plugin-api/feature-context";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { notes, policy, setSource } from "@t3tools/plugin-thread-context/context-sources";
import { memoryRelease } from "@t3tools/plugin-thread-context/project-memory-metadata";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { deliverContextHandoffs } from "../src/orchestration-v2/ContextHandoffDelivery.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../src/orchestration-v2/runtimeLayer.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ContextCoordinator from "../src/plugins/ContextCoordinator.ts";
import * as ContextDeliveryStore from "../src/plugins/ContextDeliveryStore.ts";
import * as ContextRegistry from "../src/plugins/ContextRegistry.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureEvidenceHost from "../src/plugins/FeatureEvidenceHost.ts";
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
      Layer.provideMerge(
        Layer.mergeAll(ContextCoordinator.layer, DomainCommit.layer, FeatureEvidenceHost.layer),
      ),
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
          OrchestrationEventStore.layer,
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

// The emitted notes plugin proposes a fresh session, and the host must stop trusting the proposal
// as soon as either the covered history or the note it was built from moves.
const transitionProof = Effect.fn("ContextProof.transition")(function* (
  filename: string,
  releases: ReadonlyArray<FeaturePluginRelease>,
) {
  yield* Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const contexts = yield* ContextRegistry.ContextRegistry;
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    const commits = yield* DomainCommit.DomainCommit;
    const now = DateTime.makeUnsafe("2026-12-01T00:00:00Z");
    const past = makeRun(scope.threadId, RunId.make("past-run"), now);
    const prompt = makeMessage(scope.threadId, past.userMessageId, now, {
      role: "user",
      runId: past.id,
    });
    yield* sink.write({
      events: [
        threadCreatedEvent(
          "transition-created",
          makeThread(scope.threadId, now, { projectId: scope.projectId }),
        ),
        runEvent("transition-past-run", "run.created", past),
        messageUpdatedEvent("transition-past-prompt", prompt),
      ],
    });
    const history = yield* sink.write({
      events: [
        turnItemUpdatedEvent("transition-past-item", {
          id: TurnItemId.make("past-item"),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          threadId: scope.threadId,
          runId: past.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          messageId: prompt.id,
          text: prompt.text,
          attachments: [],
          inputIntent: "turn_start",
        }),
      ],
    });
    const turn = { ...delivery("transition").turn, nativeThreadId: "native-before" };
    yield* projectContextTurn({ ...turn, scope });

    NodeAssert.equal(yield* coordinator.hasSessionTransitions, true);
    const range = { fromRunOrdinal: 1, throughRunOrdinal: 1 };
    const prepare = coordinator.prepareSessionTransition({
      turn,
      budgetBytes: 4096,
      coverage: Effect.succeed(range),
    });
    const proposal = Option.getOrThrow(yield* prepare);
    NodeAssert.equal(proposal.pluginId, notes.identity.pluginId);
    NodeAssert.equal(proposal.releaseId, notes.identity.releaseId);
    NodeAssert.equal(proposal.contributorId, notes.declaration.localId);
    NodeAssert.equal(
      proposal.summary,
      "Project note: Prefer small changes that keep existing behavior.",
    );
    NodeAssert.deepEqual(proposal.coverage, {
      ...range,
      revision: OrchestrationEventStore.evidenceRevision(history.at(-1)!.sequence, "thread"),
    });
    NodeAssert.equal(yield* proposal.isCurrent(), true);

    // The host may advance past its own write, so the coverage revision goes stale without it.
    const [written] = yield* sink.write({
      events: [runEvent("transition-past-touched", "run.updated", past)],
    });
    NodeAssert.equal(yield* proposal.isCurrent(), false);
    NodeAssert.equal(yield* proposal.isCurrent(written!.sequence), true);

    const changeNote = (id: string, text: string | null) =>
      commits.execute(
        {
          ...notes.identity,
          domainId: notes.domain.localId,
          generation: contexts.get(notes.identity.pluginId, notes.declaration.localId)!.generation,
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
    const refreshed = Option.getOrThrow(yield* prepare);
    NodeAssert.equal(yield* refreshed.isCurrent(), true);
    // A domain commit leaves the thread's own events alone, so only the note's fence can move here.
    yield* changeNote("replace-note", "Rewrite freely.");
    NodeAssert.equal(yield* refreshed.isCurrent(), false);
    NodeAssert.equal(yield* refreshed.isCurrent(written!.sequence), false);
    const replaced = Option.getOrThrow(yield* prepare);
    NodeAssert.equal(replaced.summary, "Project note: Rewrite freely.");
    NodeAssert.deepEqual(replaced.coverage, refreshed.coverage);
    NodeAssert.equal(yield* replaced.isCurrent(), true);

    yield* changeNote("remove-note", null);
    NodeAssert.equal(yield* replaced.isCurrent(), false);
    NodeAssert.ok(Option.isNone(yield* prepare));
  }).pipe(Effect.provide(host(filename, scope.environmentId, releases)), Effect.scoped);
  yield* Console.log(
    "Verified an emitted session transition: its proposal, coverage revision and domain source fence.",
  );
});

// A provider that is new to the thread gets the plugin's cited summaries, before and after a restart.
// Without them the same handoff still arrives, and its receipt says so.
const handoffProof = Effect.fn("ContextProof.handoff")(function* (
  filename: string,
  releases: ReadonlyArray<FeaturePluginRelease>,
) {
  const now = DateTime.makeUnsafe("2026-12-01T00:00:00Z");
  const itemOf = (index: number) => TurnItemId.make(`handoff-item-${index}`);
  const indexes = Array.from({ length: 12 }, (_, index) => index);
  const text = (index: number) => `Request ${index}: ${"detail ".repeat(200)}`;
  const seedHistory = Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    for (const index of indexes) {
      const run = {
        ...makeRun(scope.threadId, RunId.make(`handoff-run-${index}`), now),
        ordinal: index + 10,
      };
      const message = makeMessage(scope.threadId, MessageId.make(`handoff-message-${index}`), now, {
        role: "user",
        runId: run.id,
        text: text(index),
      });
      yield* sink.write({
        events: [
          runEvent(`handoff-run-${index}`, "run.created", run),
          messageUpdatedEvent(`handoff-message-${index}`, message),
          turnItemUpdatedEvent(`handoff-item-${index}`, {
            id: itemOf(index),
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            threadId: scope.threadId,
            runId: run.id,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index + 10,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            messageId: message.id,
            text: message.text,
            attachments: [],
            inputIntent: "turn_start",
          }),
        ],
      });
    }
  });
  const handoff: OrchestrationV2ContextHandoff = {
    id: ContextHandoffId.make("handoff-proof"),
    threadId: scope.threadId,
    targetRunId: RunId.make("context-run"),
    fromProviderThreadIds: [ProviderThreadId.make("previous-provider")],
    toProviderThreadId: ProviderThreadId.make("new-provider"),
    coveredRunOrdinals: { from: 10, to: 21 },
    strategy: "full_thread_summary",
    status: "ready",
    summaryMessageId: null,
    summaryText: "",
    history: {
      messages: indexes.map((index) => ({
        itemId: itemOf(index),
        threadId: scope.threadId,
        runId: RunId.make(`handoff-run-${index}`),
        providerThreadId: null,
        status: "completed" as const,
        kind: "user_message" as const,
        role: "user" as const,
        text: text(index),
      })),
      omittedItems: 0,
      coverage: "Earlier runs",
    },
    createdByProviderInstanceId: null,
    createdAt: now,
    updatedAt: now,
  };
  const switchProvider = Effect.fn("ContextProof.switchProvider")(function* (prompt: string) {
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    const receipts: string[] = [];
    const delivered = yield* deliverContextHandoffs({
      handoffs: [handoff],
      providerThread: {
        id: ProviderThreadId.make("new-provider"),
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("new-provider"),
        providerSessionId: null,
        appThreadId: scope.threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
      budget: 14_000,
      alreadyDeliveredItemIds: new Set(),
      pluginSummaries: (itemIds) =>
        coordinator.summarizeHandoff({
          turn: { ...delivery("handoff").turn, text: prompt },
          threadIds: new Set([scope.threadId]),
          itemIds,
          stalePluginIds: new Set(),
        }),
      persist: ({ summaryText }) => Effect.sync(() => void receipts.push(summaryText)),
    });
    yield* delivered.revalidate;
    yield* delivered.checkPluginSummaries;
    yield* delivered.offered;
    const receipt = receipts.at(-1) ?? "";
    yield* delivered.delivered;
    NodeAssert.equal(receipts.at(-1), receipt);
    return { context: delivered.context, receipt };
  });
  const summary = /\[Summary from the plugin t3\/project-memory-fixture of 4 earlier items,/;
  yield* seedHistory.pipe(
    Effect.provide(host(filename, scope.environmentId, releases)),
    Effect.scoped,
  );
  for (const _restart of [1, 2]) {
    yield* Effect.gen(function* () {
      const { context, receipt } = yield* switchProvider("Continue.");
      NodeAssert.match(context, summary);
      NodeAssert.match(context, /The user asked: Request 0: detail/);
      NodeAssert.ok(context.includes(text(11).trim()), "the newest request arrives in full");
      NodeAssert.match(receipt, /with a summary from the plugin t3\/project-memory-fixture\./);
    }).pipe(Effect.provide(host(filename, scope.environmentId, releases)), Effect.scoped);
  }
  const without = Effect.fn("ContextProof.withoutSummary")(function* (prompt: string) {
    const { context, receipt } = yield* switchProvider(prompt);
    NodeAssert.doesNotMatch(context, summary);
    NodeAssert.ok(context.includes(text(11).trim()), "the handoff goes ahead");
    NodeAssert.match(receipt, /without a summary from the plugin t3\/project-memory-fixture/);
  });
  yield* without("Please forget the summary.").pipe(
    Effect.provide(host(filename, scope.environmentId, releases)),
    Effect.scoped,
  );
  yield* without("Continue.").pipe(
    Effect.provide(
      host(filename, scope.environmentId, releases, () =>
        Promise.reject(new Error("The plugin's code is missing")),
      ),
    ),
    Effect.scoped,
  );
  yield* Console.log(
    "Verified emitted handoff summaries for a new provider, across a restart, and with a failing and an absent plugin.",
  );
});

// Context may cite any thread of its own project, archived ones included, and nothing outside it.
const projectMemoryProof = Effect.fn("ContextProof.projectMemory")(function* (
  filename: string,
  entry: string,
) {
  const now = DateTime.makeUnsafe("2026-12-01T00:00:00Z");
  const archived = ThreadId.make("archived-thread");
  const foreign = ThreadId.make("foreign-thread");
  const releases = [memoryRelease(entry)];
  const said = (threadId: ThreadId, text: string) =>
    messageUpdatedEvent(
      `memory-said-${threadId}-${text.length}`,
      makeMessage(threadId, MessageId.make(`message-${threadId}`), now, { role: "user", text }),
    );
  const cite = (
    id: string,
    threadId: ThreadId,
    budgetBytes?: ContextCoordinator.ContextDeliveryInput["budgetBytes"],
  ) => {
    const input = delivery(id, "start", budgetBytes);
    return { ...input, turn: { ...input.turn, text: `cite:${threadId}` } };
  };
  yield* Effect.gen(function* () {
    yield* seed(scope.environmentId);
    const sink = yield* EventSink.EventSinkV2;
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    yield* sink.write({
      events: [
        threadCreatedEvent(
          "memory-archived",
          makeThread(archived, now, { projectId: scope.projectId, archivedAt: now }),
        ),
        threadCreatedEvent(
          "memory-foreign",
          makeThread(foreign, now, { projectId: ProjectId.make("another-project") }),
        ),
        said(archived, "We ship on Fridays."),
        said(foreign, "Private to another project."),
      ],
    });
    NodeAssert.match(
      yield* coordinator.deliver(cite("cite-archived", archived), Effect.succeed, () => "unsent"),
      /Earlier in this project: We ship on Fridays\./,
    );
    NodeAssert.equal(
      yield* coordinator.deliver(cite("cite-foreign", foreign), Effect.succeed, () => "unsent"),
      "",
    );
    // The cited thread changes after collection, so its text must not be sent.
    const change = yield* Effect.cached(
      sink
        .write({ events: [said(archived, "We ship on Mondays instead.")] })
        .pipe(Effect.as(4096), Effect.orDie),
    );
    NodeAssert.equal(
      yield* coordinator.deliver(
        cite("cite-changed", archived, change),
        Effect.succeed,
        () => "unsent",
      ),
      "",
    );
  }).pipe(Effect.provide(host(filename, scope.environmentId, releases)), Effect.scoped);
  yield* Effect.gen(function* () {
    const coordinator = yield* ContextCoordinator.ContextCoordinator;
    NodeAssert.match(
      yield* coordinator.deliver(cite("cite-reopened", archived), Effect.succeed, () => "unsent"),
      /We ship on Mondays instead\./,
    );
  }).pipe(Effect.provide(host(filename, scope.environmentId, releases)), Effect.scoped);
  yield* handoffProof(filename, releases);
  yield* Console.log(
    "Verified emitted project context: it cited an archived thread before and after a restart, and dropped changed and foreign threads.",
  );
});

const proof = Effect.gen(function* () {
  const first = yield* acquireThreadContextArtifacts(0, "context-notes-node");
  const second = yield* acquireThreadContextArtifacts(0, "context-policy-node");
  const memory = yield* acquireThreadContextArtifacts(0, "context-memory-node");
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
  yield* transitionProof(path.join(directory, "transition.sqlite"), releases);
  yield* projectMemoryProof(path.join(directory, "memory.sqlite"), memory.entry);
  yield* Console.log(
    "Verified both Node containers, shared host services, budgets, source changes, steering, private receipts, SQLite replay protection and environment isolation.",
  );
});

const RecoveryPhase = Schema.Literals(["unsent", "pending", "missing", "accepted", "recovered"]);
type RecoveryPhase = typeof RecoveryPhase.Type;
const StoredDelivery = Schema.Struct({
  deliveryId: Schema.String,
  messageId: Schema.String,
  planDigest: Schema.String,
  status: ContextDeliveryStore.DeliveryStatus,
});
const RecoveryCheckpoint = Schema.fromJsonString(
  Schema.Struct({
    phase: RecoveryPhase,
    pid: Schema.Int,
    cursor: Schema.String,
    deliveries: Schema.Array(StoredDelivery),
  }),
);
const encodeCheckpoint = Schema.encodeEffect(RecoveryCheckpoint);
const decodeCheckpoint = Schema.decodeUnknownEffect(RecoveryCheckpoint);
const checkpointPrefix = "Context process checkpoint ";
const refusedMessage = "context-crash-before-dispatch";
const consumedMessage = "context-crash-after-consumption";
const classifyUnacknowledged = () => "uncertain" as const;

const deliveryIdentity = ({
  deliveryId,
  messageId,
  planDigest,
  status,
}: typeof StoredDelivery.Type) => ({ deliveryId, messageId, planDigest, status });
const publicReceipt = (row: typeof StoredDelivery.Type) => ({
  ...row,
  status: row.status === "pending" ? ("uncertain" as const) : row.status,
});
const storedDeliveriesSql = `
  SELECT delivery_id AS deliveryId, json_extract(request_json, '$.messageId') AS messageId,
    plan_digest AS planDigest, status
  FROM plugin_context_deliveries
  WHERE environment_id = ? AND project_id = ? AND thread_id = ?
  ORDER BY delivery_id`;
const owner = [scope.environmentId, scope.projectId, scope.threadId] as const;
const readStoredDeliveries = Schema.decodeUnknownSync(Schema.Array(StoredDelivery));

const recoveryChild = Command.make(
  "recovery-child",
  {
    phase: Flag.Literals("phase", RecoveryPhase.literals),
    directory: Flag.String("directory"),
    notesEntry: Flag.String("notes-entry"),
    policyEntry: Flag.String("policy-entry"),
    cursor: Flag.String("cursor"),
  },
  ({ phase, directory, notesEntry, policyEntry, cursor }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stdin } = yield* Stdio.Stdio;
      const releases = [notes.release(notesEntry), policy.release(policyEntry)];
      const database = path.join(directory, "state.sqlite");
      const providerLog = path.join(directory, "provider-effects.txt");
      yield* Effect.gen(function* () {
        const runtime = yield* FeatureRuntime.FeatureRuntime;
        const registry = yield* ContextRegistry.ContextRegistry;
        const coordinator = yield* ContextCoordinator.ContextCoordinator;
        const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
        const sql = yield* SqlClient.SqlClient;
        yield* Effect.addFinalizer(() =>
          fs
            .writeFileString(path.join(directory, `${phase}.finalized`), "closed")
            .pipe(Effect.orDie),
        );
        NodeAssert.deepEqual(
          runtime.catalog.map((entry) => entry.available),
          [phase !== "missing", phase !== "missing"],
        );
        const checkpoint = Effect.fn("ContextProof.checkpoint")(function* (position: string) {
          const deliveries = readStoredDeliveries(yield* sql.unsafe(storedDeliveriesSql, owner));
          const projected = (yield* journal.read(scope)).map(({ request, ...row }) =>
            deliveryIdentity({ ...row, messageId: request.messageId }),
          );
          NodeAssert.deepEqual(
            projected.toSorted((a, b) => a.deliveryId.localeCompare(b.deliveryId)),
            deliveries
              .map(publicReceipt)
              .toSorted((a, b) => a.deliveryId.localeCompare(b.deliveryId)),
          );
          const [mode] = yield* sql<{ journal_mode: string }>`PRAGMA journal_mode`;
          NodeAssert.equal(mode?.journal_mode, "wal");
          yield* Console.log(
            checkpointPrefix +
              (yield* encodeCheckpoint({ phase, pid: process.pid, cursor: position, deliveries })),
          );
        });
        // The parent's pipe keeps the crash checkpoint live and closes if the parent exits early.
        const awaitTermination = Stream.runDrain(stdin).pipe(
          Effect.andThen(Effect.die(new Error(`Parent closed the ${phase} checkpoint`))),
        );
        const consume = Effect.fn("ContextProof.consume")(function* (id: string, context: string) {
          const blocks = context.split("\n\n");
          NodeAssert.equal(blocks.length, 2);
          NodeAssert.match(blocks[0]!, /\nProject policy: /);
          NodeAssert.match(blocks[1]!, /\nProject note: /);
          const file = yield* fs.open(providerLog, { flag: "a" });
          yield* file.writeAll(new TextEncoder().encode(id + "\n"));
          yield* file.sync;
        }, Effect.scoped);
        const forbidSend = () => Effect.die(new Error(`Unexpected provider dispatch in ${phase}`));
        const refuseReplay = Effect.fn("ContextProof.refuseReplay")(function* (
          id: string,
          reason: "uncertain" | "already-delivered",
        ) {
          const input = delivery(id);
          NodeAssert.equal(
            (yield* Effect.flip(coordinator.checkReplay(input.turn))).reason,
            reason,
          );
          NodeAssert.equal(
            (yield* Effect.flip(coordinator.deliver(input, forbidSend, classifyUnacknowledged)))
              .reason,
            reason,
          );
        });

        switch (phase) {
          case "unsent": {
            yield* seed(scope.environmentId);
            const initialCursor = (yield* journal.observations(scope, policy.identity.pluginId, {}))
              .cursor;
            let prepared = false;
            const failure = yield* Effect.flip(
              coordinator.deliver(
                {
                  ...delivery(refusedMessage),
                  isCurrent: Effect.sync(() => !prepared),
                  onPrepared: () => {
                    prepared = true;
                  },
                },
                forbidSend,
                classifyUnacknowledged,
              ),
            );
            NodeAssert.equal(failure._tag, "ContextPreparationError");
            NodeAssert.equal(failure.reason, "stale");
            yield* coordinator.checkReplay(delivery(refusedMessage).turn);
            return yield* checkpoint(initialCursor).pipe(Effect.andThen(awaitTermination));
          }
          case "pending":
            return yield* coordinator.deliver(
              delivery(consumedMessage),
              (context) =>
                consume(consumedMessage, context).pipe(
                  Effect.andThen(checkpoint(cursor)),
                  Effect.andThen(awaitTermination),
                ),
              classifyUnacknowledged,
            );
          case "missing":
            yield* refuseReplay(consumedMessage, "uncertain");
            yield* coordinator.checkReplay(delivery(refusedMessage).turn);
            NodeAssert.equal(
              (yield* Effect.flip(
                coordinator.deliver(delivery(refusedMessage), forbidSend, classifyUnacknowledged),
              )).reason,
              "unavailable",
            );
            return yield* checkpoint(cursor);
          case "accepted":
            yield* refuseReplay(consumedMessage, "uncertain");
            yield* coordinator.deliver(
              delivery(refusedMessage),
              (context) => consume(refusedMessage, context),
              classifyUnacknowledged,
            );
            return yield* checkpoint(cursor).pipe(Effect.andThen(awaitTermination));
          case "recovered": {
            yield* refuseReplay(consumedMessage, "uncertain");
            yield* refuseReplay(refusedMessage, "already-delivered");
            const registration = registry.get(policy.identity.pluginId, policy.declaration.localId);
            NodeAssert.ok(registration);
            const request = { ...delivery(refusedMessage).turn, scope };
            const invocation = registration.invocation(request);
            const history = yield* invocation.queryDeliveries({});
            const records = (yield* journal.read(scope)).map(({ request, ...row }) =>
              deliveryIdentity({ ...row, messageId: request.messageId }),
            );
            const byId = (a: typeof StoredDelivery.Type, b: typeof StoredDelivery.Type) =>
              a.deliveryId.localeCompare(b.deliveryId);
            NodeAssert.equal(history.coverage, "unknown");
            NodeAssert.equal(history.nextCursor, null);
            NodeAssert.deepEqual(
              history.items.map(({ receipt }) => deliveryIdentity(receipt)).toSorted(byId),
              records.toSorted(byId),
            );
            const observations = yield* invocation.readDeliveryObservations({ cursor });
            NodeAssert.equal(observations.hasMore, false);
            NodeAssert.equal(observations.resync, undefined);
            const [unsent, pending, accepted] = ["unsent", "uncertain", "accepted"].map(
              (status) => {
                const record = records.find((row) => row.status === status);
                NodeAssert.ok(record);
                return record;
              },
            );
            NodeAssert.deepEqual(
              observations.items.map(({ receipt }) => {
                NodeAssert.equal(receipt.contributorId, policy.declaration.localId);
                NodeAssert.equal(receipt.releaseId, policy.identity.releaseId);
                return deliveryIdentity(receipt);
              }),
              [
                { ...unsent, status: "uncertain" },
                unsent,
                pending,
                { ...accepted, status: "uncertain" },
                accepted,
              ],
            );
            NodeAssert.deepEqual(
              yield* invocation.readDeliveryObservations({ cursor }),
              observations,
            );
            const caughtUp = yield* invocation.readDeliveryObservations({
              cursor: observations.cursor,
            });
            NodeAssert.deepEqual(caughtUp.items, []);
            NodeAssert.equal(caughtUp.resync, undefined);
            const otherOwner = registration.invocation({
              ...request,
              scope: { ...scope, threadId: ThreadId.make("unrelated-thread") },
            });
            NodeAssert.deepEqual((yield* otherOwner.queryDeliveries({})).items, []);
            const refusedCursor = yield* otherOwner.readDeliveryObservations({ cursor });
            NodeAssert.equal(refusedCursor.resync, "invalid-cursor");
            NodeAssert.deepEqual(refusedCursor.items, []);
            return yield* checkpoint(cursor);
          }
        }
      }).pipe(Effect.provide(host(database, scope.environmentId, releases)), Effect.scoped);
    }),
);

const processRecovery = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-context-process-recovery-" });
  const { entry: notesEntry } = yield* acquireThreadContextArtifacts(0, "context-notes-node");
  const { entry: policyEntry } = yield* acquireThreadContextArtifacts(0, "context-policy-node");
  const unavailable = (entry: string) => new URL("./missing/mf-manifest.json", entry).href;
  const runPhase = Effect.fn("ContextProof.runPhase")(
    function* (phase: RecoveryPhase, cursor = "") {
      const crash = phase === "unsent" || phase === "pending" || phase === "accepted";
      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [
            import.meta.filename,
            "recovery-child",
            "--phase",
            phase,
            "--directory",
            directory,
            "--notes-entry",
            phase === "missing" ? unavailable(notesEntry) : notesEntry,
            "--policy-entry",
            phase === "missing" ? unavailable(policyEntry) : policyEntry,
            "--cursor",
            cursor,
          ],
          {
            detached: false,
            stdin: "pipe",
            stdout: "pipe",
            stderr: "inherit",
            env: { HOME: directory, USERPROFILE: directory, T3CODE_HOME: directory },
            extendEnv: false,
            forceKillAfter: "3 seconds",
          },
        ),
      );
      const diagnosticLines: string[] = [];
      const result = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.tap((line) =>
          Effect.sync(() => {
            diagnosticLines.push(line);
            if (diagnosticLines.length > 20) diagnosticLines.shift();
          }),
        ),
        Stream.filter((line) => line.startsWith(checkpointPrefix)),
        Stream.mapEffect((line) => decodeCheckpoint(line.slice(checkpointPrefix.length))),
        Stream.runHead,
      );
      if (Option.isNone(result)) {
        const status = yield* child.exitStatus;
        return yield* Effect.die(
          new Error(
            `Missing ${phase} checkpoint (${status._tag === "Exited" ? status.code : status.signal})\n${diagnosticLines.join("\n")}`,
          ),
        );
      }
      NodeAssert.equal(result.value.phase, phase);
      NodeAssert.equal(result.value.pid, child.pid);
      NodeAssert.notEqual(child.pid, process.pid);
      if (crash) {
        yield* child.kill({ killSignal: "SIGKILL", forceKillAfter: "3 seconds" });
      }
      const status = yield* child.exitStatus;
      NodeAssert.deepEqual(
        status,
        crash ? { _tag: "Signaled", signal: "SIGKILL" } : { _tag: "Exited", code: 0 },
      );
      const finalized = yield* fs.exists(path.join(directory, `${phase}.finalized`));
      NodeAssert.equal(finalized, !crash);
      let walBytes: string | undefined;
      if (crash) {
        const wal = yield* fs.stat(path.join(directory, "state.sqlite-wal"));
        NodeAssert.ok(wal.size > 32n, `${phase} must leave SQLite WAL frames after SIGKILL`);
        walBytes = wal.size.toString();
      }
      const providerEffects = (yield* fs
        .readFileString(path.join(directory, "provider-effects.txt"))
        .pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(""),
          ),
        ))
        .trim()
        .split("\n")
        .filter(Boolean);
      yield* Console.log("Context process recovery receipt", {
        ...result.value,
        status,
        finalized,
        walBytes,
        providerEffects,
      });
      return { ...result.value, providerEffects };
    },
    Effect.scoped,
    Effect.timeout("45 seconds"),
  );

  const unsent = yield* runPhase("unsent");
  const first = unsent.deliveries[0];
  NodeAssert.ok(first);
  NodeAssert.equal(first.messageId, refusedMessage);
  NodeAssert.equal(first.status, "unsent");
  NodeAssert.equal(unsent.deliveries.length, 1);
  NodeAssert.deepEqual(unsent.providerEffects, []);

  const pending = yield* runPhase("pending", unsent.cursor);
  NodeAssert.equal(pending.deliveries.length, 2);
  NodeAssert.deepEqual(
    pending.deliveries.find((row) => row.deliveryId === first.deliveryId),
    first,
  );
  const inFlight = pending.deliveries.find((row) => row.messageId === consumedMessage);
  NodeAssert.ok(inFlight);
  NodeAssert.equal(inFlight.status, "pending");
  NodeAssert.deepEqual(pending.providerEffects, [consumedMessage]);

  const missing = yield* runPhase("missing", unsent.cursor);
  NodeAssert.deepEqual(missing.deliveries, pending.deliveries);
  NodeAssert.deepEqual(missing.providerEffects, pending.providerEffects);

  const accepted = yield* runPhase("accepted", unsent.cursor);
  NodeAssert.equal(accepted.deliveries.length, 3);
  NodeAssert.deepEqual(
    accepted.deliveries.filter((row) => row.status !== "accepted"),
    pending.deliveries,
  );
  const settled = accepted.deliveries.find((row) => row.status === "accepted");
  NodeAssert.ok(settled);
  NodeAssert.equal(settled.messageId, refusedMessage);
  NodeAssert.equal(new Set(accepted.deliveries.map(({ deliveryId }) => deliveryId)).size, 3);
  NodeAssert.ok(accepted.deliveries.every(({ planDigest }) => planDigest.length > 0));
  NodeAssert.deepEqual(accepted.providerEffects, [consumedMessage, refusedMessage]);

  const recovered = yield* runPhase("recovered", unsent.cursor);
  NodeAssert.deepEqual(recovered.deliveries, accepted.deliveries);
  NodeAssert.deepEqual(recovered.providerEffects, accepted.providerEffects);
  NodeAssert.equal(
    new Set([unsent, pending, missing, accepted, recovered].map(({ pid }) => pid)).size,
    5,
  );
  yield* Effect.sync(() => {
    using database = new NodeSqlite.DatabaseSync(path.join(directory, "state.sqlite"), {
      readOnly: true,
    });
    NodeAssert.equal(database.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    NodeAssert.deepEqual(
      readStoredDeliveries(database.prepare(storedDeliveriesSql).all(...owner)),
      accepted.deliveries,
    );
  });
  yield* Console.log(
    "Context process recovery passed with five fresh processes, three SIGKILL checkpoints, durable owner-scoped history and two controlled provider effects.",
  );
});

if (import.meta.main) {
  const command = Command.make("check-feature-context-runtime", {}, () =>
    Effect.scoped(proof).pipe(Effect.andThen(Effect.scoped(processRecovery))),
  ).pipe(Command.withSubcommands([recoveryChild]));
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
