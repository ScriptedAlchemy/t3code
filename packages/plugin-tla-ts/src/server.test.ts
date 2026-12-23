import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
} from "@t3tools/contracts";
import type { FeatureContextDeliveryObservation } from "@t3tools/plugin-api/feature-context";
import {
  FeatureProjectWorker,
  FeatureProjectWorkerError,
} from "@t3tools/plugin-api/feature-project-workers";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { describe as describeResult, reportItems, type ModelResult } from "./model.ts";

vi.hoisted(() => vi.stubGlobal("__TLA_TS_PROJECT_WORKER__", { localId: "check", version: 1 }));
const { featurePlugin, persistent, unreported } = await import("./server.ts");

const environmentId = EnvironmentId.make("environment:tla");
const projectId = ProjectId.make("project:tla");
const answer = "answer";

/** A running project worker whose first check answers only when `reply` completes. */
const slowWorker = Effect.gen(function* () {
  const scope = yield* Scope.fork(yield* Effect.scope);
  yield* featurePlugin.projectWorkers[0]!.run.pipe(
    Effect.provideService(FeatureProjectWorker, {
      project: {
        environmentId,
        projectId,
        title: "Project",
        workspaceRoot: "/project",
        archived: false,
        repositories: [],
      },
      workerId: "check",
      generation: "1",
      cache: { directory: "/cache", revision: "1", retention: "derived" },
      worktrees: () => Effect.fail(new FeatureProjectWorkerError({ reason: "unavailable" })),
    }),
    Scope.provide(scope),
    Effect.forkIn(scope, { startImmediately: true }),
  );
  const asked = yield* Deferred.make<void>();
  const reply = yield* Deferred.make<string>();
  let interrupted = 0;
  const ask = persistent(projectId, ({ action }) =>
    action === "start"
      ? Effect.succeed(null)
      : Deferred.succeed(asked, undefined).pipe(
          Effect.andThen(Deferred.await(reply)),
          Effect.onInterrupt(() => Effect.sync(() => interrupted++)),
        ),
  )({ action: "check" });
  return { scope, asked, reply, ask, interrupted: () => interrupted };
});

it.effect("fails instead of interrupting its caller when the project worker closes", () =>
  Effect.gen(function* () {
    const worker = yield* slowWorker;
    const caller = yield* Effect.forkScoped(Effect.flip(worker.ask));
    yield* Deferred.await(worker.asked);
    yield* Scope.close(worker.scope, Exit.void);
    expect(yield* Fiber.join(caller)).toBe("unavailable");
  }),
);

it.effect("keeps the worker's request running when its caller is cancelled", () =>
  Effect.gen(function* () {
    const worker = yield* slowWorker;
    const caller = yield* Effect.sleep("1 second").pipe(
      Effect.andThen(worker.ask),
      Effect.forkScoped({ startImmediately: true }),
    );
    // Returns once the woken caller has suspended, so it is waiting for the reply when cancelled.
    yield* TestClock.adjust("1 second");
    yield* Deferred.await(worker.asked);
    yield* Fiber.interrupt(caller);
    expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true);
    expect(worker.interrupted()).toBe(0);
    yield* Deferred.succeed(worker.reply, answer);
    expect(yield* worker.ask).toBe(answer);
  }),
);

/** Reports models turn by turn against a fake delivery journal, and returns what each turn sent. */
const conversation = () => {
  const journal: FeatureContextDeliveryObservation[] = [];
  return Effect.fn("test.turn")(function* (...models: ReadonlyArray<ModelResult>) {
    const items = yield* unreported(
      reportItems({ revision: "0".repeat(64), models, omitted: 0 }),
      (sourceId) =>
        Effect.succeed({
          items: journal
            .filter(({ receipt }) => receipt.sources.some((source) => source.sourceId === sourceId))
            .slice(-1),
          coverage: "complete",
        }),
    );
    const sequence = journal.length + 1;
    journal.push({
      sequence,
      kind: "delivery",
      contentErased: false,
      nativeSession: { id: "session", continuityEpoch: 0, retention: "unknown" },
      receipt: {
        deliveryId: String(sequence),
        planDigest: "digest",
        phase: "start",
        runId: RunId.make("run:tla"),
        attemptId: RunAttemptId.make("attempt:tla"),
        messageId: MessageId.make("message:tla"),
        providerThreadId: ProviderThreadId.make("provider-thread:tla"),
        status: "accepted",
        releaseId: featurePlugin.releaseId,
        contributorId: "tla-feedback",
        contributorVersion: 1,
        sources: items,
      },
    });
    return items.map(({ text }) => text);
  });
};

const modelA = { name: "counter.tla.ts", revision: "a".repeat(64) };
const modelB = { ...modelA, revision: "b".repeat(64) };
const explored = { states: 3, depth: 3 };
const violation = {
  status: "violation",
  kind: "invariant-violation",
  property: "small",
  steps: ["inc"],
  omittedSteps: 0,
  ...explored,
} as const;
const states = {
  "A pending": { ...modelA, status: "pending" },
  "A passes": { ...modelA, status: "checked", ...explored },
  "B pending": { ...modelB, status: "pending" },
  "B violates": { ...modelB, ...violation },
  "B times out": { ...modelB, status: "inconclusive", reason: "timeout", states: 0, depth: 0 },
  "B errors": { ...modelB, status: "inconclusive", reason: "error", states: 0, depth: 0 },
} satisfies Record<string, ModelResult>;
const names = Object.keys(states) as ReadonlyArray<keyof typeof states>;

it.effect.each(
  names.flatMap((from) => names.filter((to) => to !== from).map((to) => [from, to] as const)),
)("last told the agent the truth while a model alternates between %s and %s", ([from, to]) =>
  Effect.gen(function* () {
    const turn = conversation();
    for (const name of [from, to, from, to]) {
      expect(yield* turn(states[name])).toEqual([describeResult(states[name])]);
      expect(yield* turn(states[name])).toEqual([]);
    }
  }),
);

it.effect("reports a fixed model in the turn that reports another model's violation", () =>
  Effect.gen(function* () {
    const turn = conversation();
    const other = { ...modelB, name: "other.tla.ts" };
    yield* turn(states["B violates"], { ...other, status: "pending" });
    const broken = { ...other, ...violation };
    expect(yield* turn(states["A passes"], broken)).toEqual([
      describeResult(broken),
      describeResult(states["A passes"]),
    ]);
  }),
);
