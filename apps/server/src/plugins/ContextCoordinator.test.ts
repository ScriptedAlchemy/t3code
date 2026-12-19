import { describe, expect, it } from "@effect/vitest";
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
import {
  FeatureContextInvocation,
  type FeatureContextDeclaration,
  type FeatureContextImplementation,
  type FeatureContextItem,
} from "@t3tools/plugin-api/feature-context";
import {
  FeatureEvidence,
  type FeatureEvidenceWorkspace,
  type FeatureLinkedPullRequest,
} from "@t3tools/plugin-api/feature-evidence";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import effectPackageJson from "effect/package.json" with { type: "json" };

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ContextCoordinator from "./ContextCoordinator.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
import { LinkedPullRequestObservation, unavailableEvidence } from "./FeatureEvidenceHost.ts";

// Final plugin context delivery fences every cited source against the host database after the
// last plugin callback. Evidence is synthetic; its revisions use the host's SQL.
const environmentId = EnvironmentId.make("environment:context-coordinator");
const projectId = ProjectId.make("project:context-coordinator");
const threadId = ThreadId.make("thread:context-coordinator");
const otherThreadId = ThreadId.make("thread:context-coordinator-other");
const scope: PluginOperationScope = { environmentId, projectId, threadId };
const linkKey = { host: "github.com", repository: "example/repo", number: 7 };

const database = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

let eventCounter = 0;
const appendThreadEvent = (stream: ThreadId, eventType: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = ++eventCounter;
    yield* sql`INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (${`coordinator-event:${id}`}, 'thread', ${stream}, ${id}, ${eventType},
        '2026-12-18T00:00:00.000Z', 'system', ${JSON.stringify({ id: stream })}, '{}', 2)`;
  });

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Project', '/work/project', '[]', '2026-12-18', '2026-12-18')`;
  for (const id of [threadId, otherThreadId]) {
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
       interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES (${id}, ${projectId}, ${id}, 'fixture', 'fixture', 'full-access', 'default',
        NULL, '2026-12-18', '2026-12-18', NULL, NULL, '{}')`;
    yield* appendThreadEvent(id, "thread.created");
  }
});

type Change =
  | "message"
  | "unrelated-thread"
  | "unlink"
  | "unlink-relink"
  | "worktree-move"
  | "thread-deleted"
  | "foreign-owner";

const applyChange = (change: Change) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    switch (change) {
      case "message":
        return yield* appendThreadEvent(threadId, "message.updated");
      case "unrelated-thread":
        return yield* appendThreadEvent(otherThreadId, "message.updated");
      case "unlink":
        return yield* appendThreadEvent(threadId, "thread.pull-request-link-updated");
      case "unlink-relink":
        yield* appendThreadEvent(threadId, "thread.pull-request-link-updated");
        return yield* appendThreadEvent(threadId, "thread.pull-request-link-updated");
      case "worktree-move":
        return yield* appendThreadEvent(threadId, "thread.metadata-updated");
      case "thread-deleted":
        yield* appendThreadEvent(threadId, "thread.deleted");
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-12-18'
          WHERE thread_id = ${threadId}`;
        return;
      case "foreign-owner": {
        // A provider moved owners through an event on another thread's stream.
        yield* appendThreadEvent(otherThreadId, "provider-thread.updated");
        const [row] = yield* sql<{ sequence: number }>`SELECT MAX(sequence) AS sequence
          FROM orchestration_events`;
        yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes
          (thread_id, sequence, metadata_sequence) VALUES (${threadId}, ${row!.sequence}, ${row!.sequence})
          ON CONFLICT(thread_id) DO UPDATE SET sequence = excluded.sequence,
            metadata_sequence = excluded.metadata_sequence`;
        return;
      }
    }
  });

/** Each case gets its own host database, seeded with one project and two threads. */
const isolated = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    SqlClient.SqlClient | OrchestrationEventStore.OrchestrationEventStore | Scope.Scope
  >,
) => setup.pipe(Effect.andThen(effect), Effect.scoped, Effect.provide(Layer.fresh(database)));

/** Synthetic evidence whose revisions come from the same SQL final delivery checks. */
const syntheticEvidence = (
  events: OrchestrationEventStore.OrchestrationEventStore["Service"],
  version?: "2" | "3",
) =>
  FeatureEvidence.of({
    ...unavailableEvidence("unavailable"),
    readWorkspace: events
      .scopeRevision({
        projectId,
        threadId,
        ...(version === "3" ? { includeExecutionInvalidations: true as const } : {}),
      })
      .pipe(
        Effect.orDie,
        Effect.map(
          (sequence) =>
            ({
              scope,
              revision: OrchestrationEventStore.evidenceRevision(
                sequence,
                version === "3" ? "execution" : "thread",
              ),
            }) as unknown as FeatureEvidenceWorkspace,
        ),
      ),
    readLinkedPullRequest: Effect.fn("syntheticEvidence.readLinkedPullRequest")(function* () {
      const sequence = yield* events
        .linkedPullRequestRevision({ projectId, threadId })
        .pipe(Effect.orDie);
      // The host binding reports the local link revision before any provider request.
      const observer = yield* Effect.serviceOption(LinkedPullRequestObservation);
      if (Option.isSome(observer))
        observer.value.record({
          scope,
          linkKey,
          revision: OrchestrationEventStore.evidenceRevision(sequence, "linked-pr"),
        });
      return { part: "detail" } as unknown as FeatureLinkedPullRequest;
    }),
  });

interface SourceOptions {
  readonly transition?: FeatureContextImplementation["transition"];
  readonly version?: "2" | "3";
  readonly pluginId: string;
  readonly policy?: FeatureContextDeclaration["policy"];
  readonly order?: number;
  readonly read?: "thread" | "linked-pr" | "none";
  readonly pause?: Deferred.Deferred<void>;
  readonly entered?: Deferred.Deferred<void>;
  readonly isCurrent?: () => boolean;
}

const item = (localId: string, text: string): FeatureContextItem => ({
  localId,
  sourceId: `source:${localId}`,
  sourceRevision: "revision:1",
  text,
});

const registrationFor = (
  options: SourceOptions,
  events: OrchestrationEventStore.OrchestrationEventStore["Service"],
): ContextRegistry.ContextRegistrationInput => {
  const declaration: FeatureContextDeclaration = {
    localId: "context",
    version: 1,
    order: options.order ?? 0,
    policy: options.policy ?? "required",
    maxTokens: 4_096,
    phases: ["start"],
    ...(options.transition ? { sessionTransition: "1" as const } : {}),
  };
  const implementation: FeatureContextImplementation = {
    declaration,
    ...(options.transition ? { transition: options.transition } : {}),
    collect: () =>
      Effect.gen(function* () {
        const evidence = yield* FeatureEvidence;
        if (options.read === "thread") yield* evidence.readWorkspace;
        if (options.read === "linked-pr")
          yield* evidence.readLinkedPullRequest({ linkKey, part: "detail" } as never);
        if (options.entered) yield* Deferred.succeed(options.entered, undefined);
        if (options.pause) yield* Deferred.await(options.pause);
        return [item("note", `Context from ${options.pluginId}.`)];
      }),
    revalidate: () => Effect.succeed(true),
  };
  return {
    pluginId: options.pluginId,
    releaseId: "context-v1",
    generation: `generation:${options.pluginId}`,
    evidenceVersion: options.version ?? "2",
    declaration,
    implementation,
    invocation: () => ({
      scope,
      readNativeSession: Effect.die("unexpected session read"),
      readDeliveries: Effect.succeed([]),
      queryDeliveries: () => Effect.die("unexpected delivery query"),
      readDeliveryObservations: () => Effect.die("unexpected delivery observations"),
      readDomainSnapshot: (domainId: string) =>
        Effect.succeed({
          pluginId: options.pluginId,
          domainId,
          scope,
          stateVersion: 1,
          revision: 1,
          state: { enabled: true },
          relations: [],
        }),
    }),
    evidence: () => syntheticEvidence(events, options.version),
    isCurrent: options.isCurrent ?? (() => true),
  };
};

/** One host process: a fresh registry, journal store and coordinator over the shared database. */
const boot = Effect.fn("ContextCoordinator.test.boot")(function* (
  sources: ReadonlyArray<SourceOptions>,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const built = yield* Layer.build(
    Layer.mergeAll(ContextRegistry.layer, ContextDeliveryStore.layer).pipe(
      Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
      Layer.provide(SecureRandom.layerWebCrypto),
      Layer.fresh,
    ),
  );
  const registry = Context.get(built, ContextRegistry.ContextRegistry);
  const store = Context.get(built, ContextDeliveryStore.ContextDeliveryStore);
  const registrations = sources.map((source) => registrationFor(source, events));
  const selection: FeaturePluginSelection = {
    format: 1,
    plugins: registrations.map((registration) => ({
      enabled: true,
      release: {
        format: 25,
        pluginId: registration.pluginId,
        releaseId: registration.releaseId,
        hostApiVersion: FEATURE_PLUGIN_API_VERSION,
        effectVersion: effectPackageJson.version,
        reactVersion: "19.2.4",
        operations: [],
        contributions: [],
        artifacts: {
          node: {
            entry: `https://plugins.example.test/${registration.pluginId}/mf-manifest.json`,
            expose: "./feature",
          },
        },
        contexts: [registration.declaration],
        evidence: { version: registration.evidenceVersion ?? "2" },
      },
    })),
  };
  yield* registry.configure(selection);
  const lifetime = yield* Effect.scope;
  const activations = new Map<string, Scope.Closeable>();
  for (const registration of registrations) {
    const activation = yield* Scope.fork(lifetime);
    activations.set(registration.pluginId, activation);
    yield* registry.register(registration).pipe(Scope.provide(activation));
  }
  yield* registry.finish;
  const coordinator = Context.get(
    yield* Layer.build(
      ContextCoordinator.layer.pipe(
        Layer.provide(Layer.succeed(ContextRegistry.ContextRegistry, registry)),
        Layer.provide(Layer.succeed(ContextDeliveryStore.ContextDeliveryStore, store)),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          } as never),
        ),
      ),
    ),
    ContextCoordinator.ContextCoordinator,
  );
  return {
    coordinator,
    store,
    close: (pluginId: string) => Scope.close(activations.get(pluginId)!, Exit.void),
  };
});

const turn = (key = "first"): ContextCoordinator.ContextTurn => ({
  projectId,
  threadId,
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}`),
  messageId: MessageId.make(`message:${key}`),
  providerThreadId: ProviderThreadId.make("provider-thread:context-coordinator"),
  phase: "start",
  text: "Continue with the approved context.",
});

const input = (
  overrides: Partial<ContextCoordinator.ContextDeliveryInput> = {},
): ContextCoordinator.ContextDeliveryInput => ({
  turn: turn(),
  budgetBytes: 65_536,
  isCurrent: Effect.succeed(true),
  ...overrides,
});

class ProviderRefused {
  readonly _tag = "ProviderRefused";
}

/** A fake provider dispatch that records each prompt context it receives. */
const fakeProvider = () => {
  const sent: Array<string> = [];
  return {
    sent,
    send: (context: string) =>
      Effect.sync(() => {
        sent.push(context);
        return "accepted" as const;
      }),
  };
};
const classify = () => "unsent" as const;

describe("final plugin context delivery", () => {
  {
    it.effect("delivers unchanged thread and linked PR citations once, with a receipt", () =>
      isolated(
        Effect.gen(function* () {
          const { coordinator, store } = yield* boot([
            { pluginId: "example/thread", read: "thread" },
            { pluginId: "example/pr", read: "linked-pr", order: 1 },
          ]);
          const provider = fakeProvider();
          yield* coordinator.deliver(input(), provider.send, classify);
          expect(provider.sent).toEqual([
            "[Plugin context: example/thread/context/note]\nContext from example/thread.\n\n" +
              "[Plugin context: example/pr/context/note]\nContext from example/pr.",
          ]);
          const [receipt] = yield* store.read(scope);
          expect(receipt?.status).toBe("accepted");
          expect(receipt?.plan.map((entry) => entry.pluginId)).toEqual([
            "example/thread",
            "example/pr",
          ]);
          // The same attempt and message never reach the provider twice.
          const replay = yield* coordinator.checkReplay(turn()).pipe(Effect.flip);
          expect(replay.reason).toBe("already-delivered");
        }),
      ),
    );

    it.effect("sends a prompt unchanged with no context contributors and keeps no journal", () =>
      isolated(
        Effect.gen(function* () {
          const { coordinator, store } = yield* boot([]);
          const provider = fakeProvider();
          const long = { ...turn(), text: "x".repeat(300_000) };
          expect(yield* coordinator.hasContributors("start")).toBe(false);
          yield* coordinator.deliver(input({ turn: long }), provider.send, classify);
          expect(provider.sent).toEqual([""]);
          expect(yield* store.read(scope)).toEqual([]);
        }),
      ),
    );

    const cases: ReadonlyArray<{
      readonly read: "thread" | "linked-pr";
      readonly change: Change;
      readonly stale: boolean;
    }> = [
      { read: "linked-pr", change: "message", stale: false },
      { read: "linked-pr", change: "unrelated-thread", stale: false },
      { read: "linked-pr", change: "unlink", stale: true },
      { read: "linked-pr", change: "unlink-relink", stale: true },
      { read: "linked-pr", change: "worktree-move", stale: true },
      { read: "linked-pr", change: "thread-deleted", stale: true },
      { read: "thread", change: "unrelated-thread", stale: false },
      { read: "thread", change: "message", stale: true },
      { read: "thread", change: "foreign-owner", stale: true },
    ];
    for (const policy of ["required", "optional"] as const) {
      it.effect.each(cases)(
        `${policy} $read context after $change while another contributor waits`,
        ({ read, change, stale }) =>
          isolated(
            Effect.gen(function* () {
              const pause = yield* Deferred.make<void>();
              const entered = yield* Deferred.make<void>();
              const { coordinator, store } = yield* boot([
                { pluginId: "example/reader", read, policy },
                { pluginId: "example/slow", read: "none", order: 1, pause, entered },
              ]);
              const provider = fakeProvider();
              const fiber = yield* coordinator
                .deliver(input(), provider.send, classify)
                .pipe(Effect.forkChild);
              yield* Deferred.await(entered);
              yield* applyChange(change);
              yield* Deferred.succeed(pause, undefined);
              const exit = yield* Fiber.await(fiber);
              const receipts = yield* store.read(scope);
              if (!stale) {
                expect(Exit.isSuccess(exit)).toBe(true);
                expect(provider.sent[0]).toContain("example/reader");
                expect(receipts.map((receipt) => receipt.status)).toEqual(["accepted"]);
                return;
              }
              if (policy === "required") {
                expect(Exit.isFailure(exit)).toBe(true);
                expect(provider.sent).toEqual([]);
                expect(receipts.map((receipt) => receipt.status)).toEqual(["unsent"]);
                return;
              }
              // Stale optional context is omitted and the receipt names only what was sent.
              expect(Exit.isSuccess(exit)).toBe(true);
              expect(provider.sent).toEqual([
                "[Plugin context: example/slow/context/note]\nContext from example/slow.",
              ]);
              const accepted = receipts.find((receipt) => receipt.status === "accepted");
              expect(accepted?.plan.map((entry) => entry.pluginId)).toEqual(["example/slow"]);
            }),
          ),
      );
    }

    it.effect.each(["required", "optional"] as const)(
      "%s context from a generation replaced during collection never reaches the provider",
      (policy) =>
        isolated(
          Effect.gen(function* () {
            let current = true;
            const pause = yield* Deferred.make<void>();
            const entered = yield* Deferred.make<void>();
            const { coordinator } = yield* boot([
              { pluginId: "example/replaced", read: "linked-pr", policy, isCurrent: () => current },
              { pluginId: "example/slow", read: "none", order: 1, pause, entered },
            ]);
            const provider = fakeProvider();
            const fiber = yield* coordinator
              .deliver(input(), provider.send, classify)
              .pipe(Effect.forkChild);
            yield* Deferred.await(entered);
            current = false;
            yield* Deferred.succeed(pause, undefined);
            const exit = yield* Fiber.await(fiber);
            expect(Exit.isSuccess(exit)).toBe(policy === "optional");
            expect(provider.sent.join()).not.toContain("example/replaced");
          }),
        ),
    );

    it.effect("fails closed when the turn target changes before dispatch", () =>
      isolated(
        Effect.gen(function* () {
          const { coordinator, store } = yield* boot([
            { pluginId: "example/pr", read: "linked-pr" },
          ]);
          const provider = fakeProvider();
          const error = yield* coordinator
            .deliver(input({ isCurrent: Effect.succeed(false) }), provider.send, classify)
            .pipe(Effect.flip);
          expect(error._tag).toBe("ContextPreparationError");
          expect(provider.sent).toEqual([]);
          expect((yield* store.read(scope)).map((receipt) => receipt.status)).toEqual(["unsent"]);
        }),
      ),
    );

    it.effect("a refused prompt stays retryable; a lost acknowledgement does not", () =>
      isolated(
        Effect.gen(function* () {
          const { coordinator } = yield* boot([{ pluginId: "example/pr", read: "linked-pr" }]);
          yield* coordinator
            .deliver(input(), () => Effect.fail(new ProviderRefused()), classify)
            .pipe(Effect.flip);
          yield* coordinator.checkReplay(turn());
          yield* coordinator
            .deliver(
              input(),
              () => Effect.fail(new ProviderRefused()),
              () => "uncertain" as const,
            )
            .pipe(Effect.flip);
          const replay = yield* coordinator.checkReplay(turn()).pipe(Effect.flip);
          expect(replay.reason).toBe("uncertain");
        }),
      ),
    );

    it.effect("cancellation during collection sends nothing and writes no receipt", () =>
      isolated(
        Effect.gen(function* () {
          const pause = yield* Deferred.make<void>();
          const entered = yield* Deferred.make<void>();
          const { coordinator, store } = yield* boot([
            { pluginId: "example/slow", read: "linked-pr", pause, entered },
          ]);
          const provider = fakeProvider();
          const fiber = yield* coordinator
            .deliver(input(), provider.send, classify)
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* Fiber.interrupt(fiber);
          expect(provider.sent).toEqual([]);
          expect(yield* store.read(scope)).toEqual([]);
          yield* coordinator.checkReplay(turn());
        }),
      ),
    );

    it.effect("cancellation during provider dispatch leaves delivery uncertain", () =>
      isolated(
        Effect.gen(function* () {
          const { coordinator, store } = yield* boot([
            { pluginId: "example/pr", read: "linked-pr" },
          ]);
          const dispatched = yield* Deferred.make<void>();
          const fiber = yield* coordinator
            .deliver(
              input(),
              () => Deferred.succeed(dispatched, undefined).pipe(Effect.andThen(Effect.never)),
              classify,
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(dispatched);
          yield* Fiber.interrupt(fiber);
          expect((yield* store.read(scope)).map((receipt) => receipt.status)).toEqual([
            "uncertain",
          ]);
          const replay = yield* coordinator.checkReplay(turn()).pipe(Effect.flip);
          expect(replay.reason).toBe("uncertain");
        }),
      ),
    );

    it.effect("a restarted host keeps accepted and in-flight receipts out of a resend", () =>
      isolated(
        Effect.gen(function* () {
          const first = yield* boot([{ pluginId: "example/pr", read: "linked-pr" }]);
          yield* first.coordinator.deliver(input(), fakeProvider().send, classify);
          // The process stops after reserving a second turn's receipt, before the provider answers.
          const lost = { ...turn("lost") };
          yield* first.store.begin(
            {
              ...lost,
              scope,
            },
            [],
          );

          const restarted = yield* boot([{ pluginId: "example/pr", read: "linked-pr" }]);
          expect((yield* restarted.coordinator.checkReplay(turn()).pipe(Effect.flip)).reason).toBe(
            "already-delivered",
          );
          const provider = fakeProvider();
          const error = yield* restarted.coordinator
            .deliver(input({ turn: lost }), provider.send, classify)
            .pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "ContextDeliveryError", reason: "uncertain" });
          expect(provider.sent).toEqual([]);
          // Pending after a process loss reads as uncertain, never as provider acceptance.
          expect(
            (yield* restarted.store.read(scope)).find(
              (receipt) => receipt.request.messageId === lost.messageId,
            )?.status,
          ).toBe("uncertain");
        }),
      ),
    );

    it.effect("a plugin unloaded during collection makes its required context unavailable", () =>
      isolated(
        Effect.gen(function* () {
          const pause = yield* Deferred.make<void>();
          const entered = yield* Deferred.make<void>();
          const { coordinator, close } = yield* boot([
            { pluginId: "example/unloading", read: "linked-pr", pause, entered },
          ]);
          const provider = fakeProvider();
          const fiber = yield* coordinator
            .deliver(input(), provider.send, classify)
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* close("example/unloading");
          const error = yield* Fiber.join(fiber).pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "ContextPreparationError", reason: "unavailable" });
          expect(provider.sent).toEqual([]);
        }),
      ),
    );
  }
});

const seedTransitionHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
    VALUES ('past', ${threadId}, 1, 'fixture', 'pt', 'completed', '2026-12-18', '2026-12-18', '{"userMessageId":"prompt"}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_messages
    (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
    VALUES ('prompt', ${threadId}, 'past', 'user', 0, '2026-12-18', '2026-12-18', '{}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
    VALUES ('past-item', ${threadId}, 'past', 1, 'user_message', 'completed', '2026-12-18', '{"messageId":"prompt"}')`;
});

const transitionInput = {
  turn: { ...turn(), nativeThreadId: "native-before" },
  coverage: Effect.succeed({ fromRunOrdinal: 1, throughRunOrdinal: 1 }),
  budgetBytes: 8,
};
const restart = ({
  coverage,
}: Parameters<NonNullable<FeatureContextImplementation["transition"]>>[0]) =>
  Effect.succeed({ action: "restart" as const, coverage, summary: "summary" });

describe("session transition admission", () => {
  it.effect(
    "binds a scoped callback to v3 evidence, host writes, erasure and release lifetime",
    () =>
      isolated(
        Effect.gen(function* () {
          yield* seedTransitionHistory;
          const sql = yield* SqlClient.SqlClient;
          const pluginId = "example/context";
          let isolatedCallback = false;
          const { coordinator, close } = yield* boot([
            {
              pluginId,
              version: "3",
              transition: (request) =>
                Effect.gen(function* () {
                  isolatedCallback = Option.isNone(
                    yield* Effect.serviceOption(SqlClient.SqlClient),
                  );
                  const workspace = yield* (yield* FeatureEvidence).readWorkspace;
                  if (
                    request.maxSummaryBytes !== 8 ||
                    request.coverage.revision !== workspace.revision ||
                    request.turn.scope.threadId !== threadId ||
                    request.turn.nativeThreadId !== "native-before"
                  )
                    return { action: "continue" as const };
                  return yield* restart(request);
                }),
            },
          ]);
          expect(yield* coordinator.hasSessionTransitions).toBe(true);
          const prepare = coordinator.prepareSessionTransition(transitionInput);
          const selected = Option.getOrThrow(yield* prepare);
          expect(isolatedCallback).toBe(true);
          expect(selected).toMatchObject({
            pluginId,
            releaseId: "context-v1",
            contributorId: "context",
            summary: "summary",
          });
          yield* applyChange("unrelated-thread");
          expect(yield* selected.isCurrent()).toBe(true);
          yield* applyChange("foreign-owner");
          expect(yield* selected.isCurrent()).toBe(false);
          const refreshed = Option.getOrThrow(yield* prepare);
          yield* appendThreadEvent(threadId, "context-handoff.updated");
          const [event] = yield* sql<{
            sequence: number;
          }>`SELECT MAX(sequence) AS sequence FROM orchestration_events`;
          expect(yield* refreshed.isCurrent()).toBe(false);
          expect(yield* refreshed.isCurrent(event!.sequence)).toBe(true);
          yield* sql`INSERT INTO plugin_context_erased_threads VALUES (${threadId})`;
          expect(yield* refreshed.isCurrent(event!.sequence)).toBe(false);
          expect(Option.isNone(yield* prepare)).toBe(true);
          yield* close(pluginId);
          expect(refreshed.isGenerationCurrent()).toBe(false);
        }),
      ),
  );

  it.effect("withdrawal of the consent read by a transition invalidates the prepared handoff", () =>
    isolated(
      Effect.gen(function* () {
        yield* seedTransitionHistory;
        const sql = yield* SqlClient.SqlClient;
        const pluginId = "example/context";
        yield* sql`INSERT INTO plugin_domain_namespaces (plugin_id, domain_id) VALUES (${pluginId}, 'permissions')`;
        yield* sql`INSERT INTO plugin_domain_aggregates (plugin_id, domain_id, thread_id, state_version, revision, snapshot_json)
        VALUES (${pluginId}, 'permissions', ${threadId}, 1, 1, '{"enabled":true}')`;
        const { coordinator } = yield* boot([
          {
            pluginId,
            transition: (request) =>
              Effect.gen(function* () {
                yield* (yield* FeatureContextInvocation).readDomainSnapshot("permissions");
                return yield* restart(request);
              }),
          },
        ]);
        const selected = Option.getOrThrow(
          yield* coordinator.prepareSessionTransition(transitionInput),
        );
        expect(yield* selected.isCurrent()).toBe(true);
        yield* sql`UPDATE plugin_domain_aggregates SET revision = 2, snapshot_json = '{"enabled":false}'
        WHERE plugin_id = ${pluginId} AND domain_id = 'permissions' AND thread_id = ${threadId}`;
        expect(yield* selected.isCurrent()).toBe(false);
      }),
    ),
  );

  it.effect("never calls a contributor for missing, partial or replayed history", () =>
    isolated(
      Effect.gen(function* () {
        let calls = 0;
        const { coordinator, store } = yield* boot([
          {
            pluginId: "example/context",
            transition: (request) => {
              calls++;
              return restart(request);
            },
          },
        ]);
        const prepare = coordinator.prepareSessionTransition(transitionInput);
        expect(Option.isNone(yield* prepare)).toBe(true);
        yield* seedTransitionHistory;
        expect(
          Option.isNone(
            yield* coordinator.prepareSessionTransition({
              ...transitionInput,
              coverage: Effect.succeed({ fromRunOrdinal: 1, throughRunOrdinal: 2 }),
            }),
          ),
        ).toBe(true);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('answer', ${threadId}, 'past', 'assistant', 0, '2026-12-18', '2026-12-18', '{}')`;
        expect(Option.isNone(yield* prepare)).toBe(true);
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
          VALUES ('answer-item', ${threadId}, 'past', 2, 'assistant_message', 'completed', '2026-12-18', '{"messageId":"answer"}')`;
        const id = yield* store.begin({ ...transitionInput.turn, scope }, []);
        expect(Option.isNone(yield* prepare)).toBe(true);
        yield* store.settle(id, "accepted");
        expect(Option.isNone(yield* prepare)).toBe(true);
        expect(calls).toBe(0);
      }),
    ),
  );

  it.effect.each(["wrong-range", "oversized", "revoked", "failed"] as const)(
    "rejects a %s required transition",
    (failure) =>
      isolated(
        Effect.gen(function* () {
          yield* seedTransitionHistory;
          let current = true;
          const { coordinator } = yield* boot([
            {
              pluginId: "example/context",
              isCurrent: () => current,
              transition: ({ coverage }) => {
                if (failure === "failed") return Effect.die("callback defect");
                if (failure === "revoked") current = false;
                return Effect.succeed({
                  action: "restart",
                  coverage:
                    failure === "wrong-range" ? { ...coverage, throughRunOrdinal: 2 } : coverage,
                  summary: failure === "oversized" ? "界界界" : "summary",
                });
              },
            },
          ]);
          const error = yield* Effect.flip(coordinator.prepareSessionTransition(transitionInput));
          expect(error.reason).toBe(failure === "revoked" ? "stale" : "invalid-source");
        }),
      ),
  );
});
