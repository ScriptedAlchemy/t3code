import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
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
      const fence = {
        effectId: claimed.id,
        workerId: "worker",
        attemptCount: claimed.attemptCount,
      };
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
      yield* outbox.succeedFenced({
        effectId: first.id,
        workerId: "one",
        attemptCount: first.attemptCount,
      });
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
