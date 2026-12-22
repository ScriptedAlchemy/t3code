import { EnvironmentId, ProjectId } from "@t3tools/contracts";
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
import { vi } from "vite-plus/test";

vi.hoisted(() => vi.stubGlobal("__TLA_TS_PROJECT_WORKER__", { localId: "check", version: 1 }));
const { featurePlugin, persistent } = await import("./server.ts");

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
    const caller = yield* Effect.forkScoped(worker.ask);
    yield* Deferred.await(worker.asked);
    yield* Fiber.interrupt(caller);
    expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true);
    expect(worker.interrupted()).toBe(0);
    yield* Deferred.succeed(worker.reply, answer);
    expect(yield* worker.ask).toBe(answer);
  }),
);
