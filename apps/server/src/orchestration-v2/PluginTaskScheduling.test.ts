import { expect, it } from "effect-rstest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { FeatureTaskDeclaration } from "@t3tools/plugin-api/feature-domain";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";

const scope = {
  environmentId: EnvironmentId.make("task-scheduling-environment"),
  projectId: ProjectId.make("task-scheduling-project"),
  threadId: ThreadId.make("task-scheduling-thread"),
};
const policy: FeatureTaskDeclaration = {
  localId: "evaluate",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 2,
  timeoutMs: 1_000,
  retryDelayMs: 0,
};
const layer = EffectOutbox.layer.pipe(Layer.provide(Sqlite.layerMemory));
const task = (
  id: string,
  declaration = policy,
  pluginId = "example/scheduler",
  threadId = scope.threadId,
) =>
  ({
    id,
    commandId: CommandId.make(`command-${id}`),
    threadId,
    request: {
      type: "plugin.task",
      pluginId,
      releaseId: "release-1",
      domainId: "work",
      stateVersion: 1,
      scope: { ...scope, threadId },
      policy: declaration,
      task: {
        localId: declaration.localId,
        version: declaration.version,
        key: id,
        serializationKey: id,
        payload: null,
        ...(declaration.coalescing === "latest" ? { coalescingKey: "latest-evidence" } : {}),
      },
    },
  }) satisfies EffectOutbox.PendingOrchestrationEffectV2;
const eligible = (
  declaration = policy,
  pluginId = "example/scheduler",
): EffectOutbox.PluginTaskEligibility => ({
  pluginId,
  domainId: "work",
  stateVersion: 1,
  generation: "generation-1",
  policy: declaration,
});
const core = (id: string) =>
  ({
    id,
    commandId: CommandId.make(`command-${id}`),
    threadId: scope.threadId,
    request: {
      type: "provider-session.detach",
      providerSessionId: ProviderSessionId.make("session-scheduling"),
    },
  }) satisfies EffectOutbox.PendingOrchestrationEffectV2;

it.effect("retires a deferred claim even when the same worker reclaims the same attempt", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const workerId = "worker";
    const claim = outbox
      .claimNext({ workerId, pluginTasks: [eligible()] })
      .pipe(Effect.map((row) => EffectOutbox.claimFence(Option.getOrThrow(row), workerId)));
    yield* outbox.enqueue([task("deferred")]);
    const old = yield* claim;
    expect(yield* outbox.deferFenced(old)).toBe(true);
    const current = yield* claim;
    expect(current.attemptCount).toBe(1);
    expect(yield* outbox.isClaimCurrent(old)).toBe(false);
    expect(yield* outbox.deferFenced(old)).toBe(false);
    expect(yield* outbox.cancelFenced(old)).toBe(false);
    expect(yield* outbox.retry({ ...old, error: "late", delayMs: 0 })).toBe(false);
    expect(yield* outbox.fail({ ...old, error: "late" })).toBe(false);
    expect(yield* outbox.succeed(old)).toBe(false);
    expect(yield* outbox.succeedFenced(old)).toBe(false);
    expect(yield* outbox.isClaimCurrent(current)).toBe(true);
    expect(yield* outbox.succeedFenced(current)).toBe(true);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "coalesces only newly committed tasks in the same owner group and fences a superseded running attempt",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const latest: FeatureTaskDeclaration = { ...policy, coalescing: "latest" };
      const old = task("old", latest);
      yield* outbox.enqueue([old]);
      const claimed = Option.getOrThrow(
        yield* outbox.claimNext({ workerId: "worker", pluginTasks: [eligible(latest)] }),
      );
      const fence = EffectOutbox.claimFence(claimed, "worker");
      yield* outbox.enqueue([
        task("new", latest),
        task("other-owner", latest, "example/unrelated"),
      ]);
      expect(Option.getOrThrow(yield* outbox.get(old.id)).status).toBe("cancelled");
      expect(yield* outbox.isClaimCurrent(fence)).toBe(false);
      expect(yield* outbox.succeedFenced(fence)).toBe(false);
      yield* outbox.enqueue([old]);
      expect(Option.getOrThrow(yield* outbox.get("new")).status).toBe("pending");
      expect(Option.getOrThrow(yield* outbox.get("other-owner")).status).toBe("pending");
      yield* outbox.enqueue([task("newest", latest)]);
      expect(Option.getOrThrow(yield* outbox.get("new")).status).toBe("cancelled");
      expect(
        Option.getOrThrow(
          yield* outbox.claimNext({ workerId: "worker", pluginTasks: [eligible(latest)] }),
        ).id,
      ).toBe("newest");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "shares the turn lane with core work while maintenance remains independent and unavailable turn tasks park",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const turn: FeatureTaskDeclaration = { ...policy, localId: "before-turn", lane: "turn" };
      const handlers = [eligible(turn), eligible()];
      yield* outbox.enqueue([task("turn-task", turn), core("core"), task("maintenance")]);
      const first = Option.getOrThrow(
        yield* outbox.claimNext({
          workerId: "one",
          pluginTasks: handlers,
          maxRunningMaintenance: 0,
        }),
      );
      expect(first.id).toBe("turn-task");
      const second = Option.getOrThrow(
        yield* outbox.claimNext({
          workerId: "two",
          pluginTasks: handlers,
          maxRunningMaintenance: 1,
        }),
      );
      expect(second.id).toBe("maintenance");
      expect(
        Option.isNone(yield* outbox.claimNext({ workerId: "three", pluginTasks: handlers })),
      ).toBe(true);
      yield* outbox.succeedFenced(EffectOutbox.claimFence(first, "one"));
      const third = Option.getOrThrow(
        yield* outbox.claimNext({ workerId: "three", pluginTasks: handlers }),
      );
      expect(third.id).toBe("core");
      yield* outbox.succeed({ effectId: third.id, workerId: "three" });
      yield* outbox.enqueue([task("parked", turn, "example/absent"), core("core-after-absent")]);
      expect(
        Option.getOrThrow(yield* outbox.claimNext({ workerId: "four", pluginTasks: handlers })).id,
      ).toBe("core-after-absent");
      expect(Option.getOrThrow(yield* outbox.get("parked"))).toMatchObject({
        status: "pending",
        attemptCount: 0,
      });
    }).pipe(Effect.provide(layer)),
);

it.effect("ages eligible maintenance work without bypassing the reserved turn capacity", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const pluginTasks = [eligible()];
    yield* outbox.enqueue([task("waiting"), core("first-turn")]);
    expect(Option.getOrThrow(yield* outbox.claimNext({ workerId: "first", pluginTasks })).id).toBe(
      "first-turn",
    );
    yield* outbox.succeed({ effectId: "first-turn", workerId: "first" });
    yield* TestClock.adjust(Duration.seconds(31));
    yield* outbox.enqueue([core("next-turn")]);
    expect(
      Option.getOrThrow(
        yield* outbox.claimNext({ workerId: "maintenance", pluginTasks, maxRunningMaintenance: 1 }),
      ).id,
    ).toBe("waiting");
    yield* outbox.enqueue([task("another-maintenance")]);
    expect(
      Option.getOrThrow(
        yield* outbox.claimNext({ workerId: "next", pluginTasks, maxRunningMaintenance: 1 }),
      ).id,
    ).toBe("next-turn");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "enforces resource capacities across threads without occupying an unrelated resource class",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const cpu: FeatureTaskDeclaration = { ...policy, localId: "cpu", resourceClass: "cpu" };
      const network: FeatureTaskDeclaration = {
        ...policy,
        localId: "network",
        resourceClass: "network",
      };
      const pluginTasks = [eligible(cpu), eligible(network)];
      yield* outbox.enqueue([
        task("cpu-one", cpu),
        task("cpu-two", cpu, "example/scheduler", ThreadId.make("another-thread")),
        task("network", network),
      ]);
      const first = Option.getOrThrow(yield* outbox.claimNext({ workerId: "one", pluginTasks }));
      expect(first.id).toBe("cpu-one");
      expect(Option.getOrThrow(yield* outbox.claimNext({ workerId: "two", pluginTasks })).id).toBe(
        "network",
      );
      expect(Option.isNone(yield* outbox.claimNext({ workerId: "three", pluginTasks }))).toBe(true);
      expect(Option.isNone(yield* outbox.nextClaimableAt({ pluginTasks }))).toBe(true);
      expect(
        Option.getOrThrow(
          yield* outbox.claimNext({
            workerId: "three",
            pluginTasks,
            maxRunningResources: { cpu: 2 },
          }),
        ).id,
      ).toBe("cpu-two");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "counts model-calling tasks that run for minutes apart from short ones, so neither waits behind the other",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const short: FeatureTaskDeclaration = {
        ...policy,
        localId: "score",
        resourceClass: "generation",
        timeoutMs: 30_000,
      };
      const long: FeatureTaskDeclaration = { ...short, localId: "map", timeoutMs: 600_000 };
      const pluginTasks = [eligible(short), eligible(long)];
      // Enqueued long first: two ten-minute tasks are already running when the short ones come.
      yield* outbox.enqueue(["a", "b", "c"].map((name) => task(`long-${name}`, long)));
      yield* outbox.enqueue(["a", "b", "c"].map((name) => task(`short-${name}`, short)));
      const claimed: string[] = [];
      for (const workerId of ["one", "two", "three", "four"])
        claimed.push(Option.getOrThrow(yield* outbox.claimNext({ workerId, pluginTasks })).id);
      expect(claimed).toEqual(["long-a", "long-b", "short-a", "short-b"]);
      // Each kind is at its own limit of two; the third of each waits for one of its kind to end.
      expect(Option.isNone(yield* outbox.claimNext({ workerId: "five", pluginTasks }))).toBe(true);
      expect(Option.isNone(yield* outbox.nextClaimableAt({ pluginTasks }))).toBe(true);
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps a delayed retry ahead of its queue until cancellation, isolated by owner", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const shared = (id: string, pluginId?: string, domainId = "work") => {
      const row = task(id, policy, pluginId);
      return {
        ...row,
        request: {
          ...row.request,
          domainId,
          task: { ...row.request.task, serializationKey: "reports" },
        },
      };
    };
    const pluginTasks = [
      eligible(),
      eligible(policy, "example/other"),
      { ...eligible(), domainId: "other" },
    ];
    const claim = (workerId: string) => outbox.claimNext({ workerId, pluginTasks });
    yield* outbox.enqueue([shared("first"), shared("waiting")]);
    const first = Option.getOrThrow(yield* claim("one"));
    expect(first.id).toBe("first");
    expect(Option.isNone(yield* claim("two"))).toBe(true);
    yield* outbox.enqueue([
      shared("plugin", "example/other"),
      shared("domain", undefined, "other"),
    ]);
    const independent = new Set(["domain", "plugin"]);
    for (let i = 0; i < 2; i++) {
      const other = Option.getOrThrow(yield* claim("two"));
      expect(independent.delete(other.id)).toBe(true);
      yield* outbox.succeedFenced(EffectOutbox.claimFence(other, "two"));
    }
    expect(
      yield* outbox.retry({
        ...EffectOutbox.claimFence(first, "one"),
        error: "retry",
        delayMs: 500,
      }),
    ).toBe(true);
    expect(Option.isNone(yield* claim("two"))).toBe(true);
    expect(Option.getOrThrow(yield* outbox.get("waiting")).attemptCount).toBe(0);
    yield* TestClock.adjust(Duration.millis(500));
    const retry = Option.getOrThrow(yield* claim("two"));
    expect(retry).toMatchObject({ id: "first", attemptCount: 2 });
    expect(yield* outbox.cancelFenced(EffectOutbox.claimFence(retry, "two"))).toBe(true);
    expect(Option.getOrThrow(yield* claim("three"))).toMatchObject({
      id: "waiting",
      attemptCount: 1,
    });
  }).pipe(Effect.provide(layer)),
);
