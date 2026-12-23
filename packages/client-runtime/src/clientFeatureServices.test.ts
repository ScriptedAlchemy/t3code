import {
  EnvironmentId,
  FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  defineFeatureService,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { createClientServiceContainer, invokeClientService } from "./clientFeatureServices.ts";

const LIMIT = FEATURE_PLUGIN_STARTUP_TIMEOUT_MS;
const service = (pluginId: string) =>
  defineFeatureService({
    id: `service/${pluginId}`,
    version: "1",
    scope: "thread",
    target: "native",
    input: Schema.String,
    output: Schema.String,
    error: Schema.Never,
  });
const tokenOf = (pluginId: string) => {
  const { id, version, scope, target } = service(pluginId);
  return { id, version, scope, target };
};
/** One dependency is enough for every case here. */
const uses = (pluginId: string) =>
  [{ localId: pluginId, token: tokenOf(pluginId), providers: [pluginId] }] as const;
const owner = {
  environmentId: EnvironmentId.make("environment"),
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make("thread"),
  session: {},
};
const unavailable = { ok: false, code: "unavailable", retryable: false };

/** A start that finishes when the test opens it. */
function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { open: resolve, start: Effect.promise(() => promise) };
}

interface Provider {
  readonly start?: Effect.Effect<void, string, Scope.Scope>;
  /** Runs in the finalizer, before it records `stop`. */
  readonly cleanup?: Effect.Effect<void>;
  readonly reply?: Effect.Effect<void>;
  readonly requires?: string;
  readonly optional?: string;
}

/** Retains one owner. Every provider `x` also gets a consumer `x-user` that requires it. */
function compose(providers: Readonly<Record<string, Provider>>) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => {
    vi.useRealTimers();
    log.mockRestore();
  });
  const events: string[] = [];
  const exits: Record<string, string> = {};
  const definitions = Object.entries(providers).flatMap(([pluginId, { requires, optional }]) => [
    {
      pluginId,
      providedServices: [{ localId: "serve", token: tokenOf(pluginId) }] as const,
      ...(requires && { requiredServices: uses(requires) }),
      ...(optional && { optionalServices: uses(optional) }),
    },
    { pluginId: `${pluginId}-user`, requiredServices: uses(pluginId) },
  ]);
  const plan = planFeatureDependencies(
    definitions,
    new Set(definitions.map(({ pluginId }) => pluginId)),
    "native",
  );
  const container = createClientServiceContainer(
    plan.order.map((pluginId) => ({
      pluginId,
      releaseId: "1",
      services: plan.plugins.find((entry) => entry.pluginId === pluginId)!.services,
      implementations:
        providers[pluginId] === undefined
          ? []
          : [
              implementFeatureService({
                localId: "serve",
                definition: service(pluginId),
                acquire: Effect.gen(function* () {
                  events.push(`start:${pluginId}`);
                  yield* Effect.addFinalizer((exit) =>
                    (providers[pluginId]!.cleanup ?? Effect.void).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          events.push(`stop:${pluginId}`);
                          exits[pluginId] = exit._tag;
                        }),
                      ),
                    ),
                  );
                  yield* providers[pluginId]!.start ?? Effect.void;
                  events.push(`ready:${pluginId}`);
                  return (text: string) =>
                    (providers[pluginId]!.reply ?? Effect.void).pipe(
                      Effect.as(`${pluginId}:${text}`),
                    );
                }),
              }),
            ],
    })),
  );
  const published: number[] = [];
  container.subscribe(() => published.push(container.blocked(owner)?.size ?? -1));
  const release = container.retain(owner);
  const call = (pluginId: string) => {
    const state: { result: unknown } = { result: "pending" };
    void invokeClientService(
      container,
      {
        owner,
        pluginId: `${pluginId}-user`,
        principal: { sessionId: "test" },
        signal: new AbortController().signal,
      },
      pluginId,
      service(pluginId),
      "hi",
    ).then((result) => {
      state.result = result;
    });
    return state;
  };
  const answer = (pluginId: string) => ({ ok: true, value: `${pluginId}:hi` });
  return { container, events, exits, published, release, call, answer, log };
}
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const stops = (events: readonly string[]) => events.filter((event) => event.startsWith("stop"));

describe("client service startup", () => {
  it.each(["a-stuck", "z-stuck"])(
    "runs a healthy provider's consumer while unrelated %s never starts",
    async (stuck) => {
      const { container, call, answer } = compose({ [stuck]: { start: Effect.never }, good: {} });
      const good = call("good");
      const waiting = call(stuck);
      await advance();
      expect(good.result).toEqual(answer("good"));
      expect(waiting.result).toBe("pending");
      expect(container.blocked(owner)).toEqual(new Set([`${stuck}-user`]));
      expect(container.withheld(owner)).toEqual(new Set());
    },
  );

  it("fails a provider and its dependents at the limit, and cleans up", async () => {
    const { container, events, call, answer, log } = compose({
      stuck: { start: Effect.never },
      middle: { requires: "stuck" },
      fallback: { optional: "stuck" },
    });
    const calls = [call("stuck"), call("middle")];
    const fallback = call("fallback");
    await advance(LIMIT - 1);
    expect([...calls, fallback].map(({ result }) => result)).toEqual(Array(3).fill("pending"));
    expect(container.withheld(owner)).toEqual(new Set());
    await advance(1);
    expect(calls.map(({ result }) => result)).toEqual([unavailable, unavailable]);
    expect(fallback.result).toEqual(answer("fallback"));
    const withheld = new Set(["stuck-user", "middle", "middle-user"]);
    expect(container.withheld(owner)).toEqual(withheld);
    expect(container.blocked(owner)).toEqual(withheld);
    expect(events).toEqual(["start:stuck", "stop:stuck", "start:fallback", "ready:fallback"]);
    const warnings = log.mock.calls.map((entry) => entry.map(String).join(" "));
    expect(warnings.filter((entry) => entry.includes("did not start in time"))).toHaveLength(1);
    expect(JSON.stringify(log.mock.calls)).toContain("stuck");
  });

  it("starts a dependent after its dependency and does not count that wait", async () => {
    const slow = gate();
    const dependent = gate();
    const { events, call, answer } = compose({
      dependent: { requires: "slow", start: dependent.start },
      slow: { start: slow.start },
    });
    const pending = call("dependent");
    await advance(LIMIT - 1);
    expect(events).toEqual(["start:slow"]);
    slow.open();
    await advance();
    expect(events).toEqual(["start:slow", "ready:slow", "start:dependent"]);
    await advance(LIMIT - 1);
    dependent.open();
    await advance();
    expect(pending.result).toEqual(answer("dependent"));
  });

  it("keeps a provider that finishes after the limit unavailable and releases what it opened", async () => {
    const opened: string[] = [];
    const late = gate();
    const { events, call } = compose({
      late: {
        // Opening a resource cannot be interrupted, so this outlives the limit.
        start: Effect.acquireRelease(
          late.start.pipe(Effect.andThen(Effect.sync(() => opened.push("open")))),
          () => Effect.sync(() => opened.push("close")),
        ),
      },
    });
    const first = call("late");
    await advance(LIMIT);
    expect(first.result).toEqual(unavailable);
    expect(events).toEqual(["start:late", "stop:late"]);
    late.open();
    await advance();
    expect(opened).toEqual(["open", "close"]);
    expect(events).not.toContain("ready:late");
    const second = call("late");
    await advance();
    expect(second.result).toEqual(unavailable);
  });

  it("closes an owner during startup without starting or announcing anything more", async () => {
    const slow = gate();
    const { container, events, published, release, call, answer } = compose({
      slow: { start: slow.start },
      required: { requires: "slow" },
      optional: { optional: "slow" },
    });
    const pending = call("slow");
    await advance();
    release();
    await advance();
    expect(pending.result).toEqual(unavailable);
    expect(events).toEqual(["start:slow", "stop:slow"]);
    expect(container.blocked(owner)).toBeNull();
    await advance(LIMIT);
    expect(events).toEqual(["start:slow", "stop:slow"]);
    expect(published).toEqual([]);
    events.length = 0;
    container.retain(owner);
    const again = call("slow");
    slow.open();
    await advance();
    expect(again.result).toEqual(answer("slow"));
    // The first start was stopped, so only the second one gets this far.
    expect(events.filter((event) => event.endsWith(":slow"))).toEqual(["start:slow", "ready:slow"]);
  });

  it("tells a finalizer whether its provider's start failed, timed out, was cancelled or worked", async () => {
    const { exits, release } = compose({
      failed: { start: Effect.fail("broken") },
      stuck: { start: Effect.never },
      cancelled: { requires: "ready", start: Effect.never },
      ready: {},
    });
    await advance();
    expect(exits).toEqual({ failed: "Failure" });
    release();
    await advance();
    expect(exits).toEqual({
      failed: "Failure",
      stuck: "Failure",
      cancelled: "Failure",
      ready: "Success",
    });

    const timed = compose({ stuck: { start: Effect.never } });
    await advance(LIMIT);
    expect(timed.exits).toEqual({ stuck: "Failure" });
  });

  it.each(["failed", "cancelled", "opening", "timed out"] as const)(
    "closes a dependency only after its %s dependent finished cleaning up",
    async (state) => {
      const cleaning = gate();
      const start = {
        failed: Effect.fail("broken"),
        cancelled: Effect.never.pipe(Effect.onInterrupt(() => cleaning.start)),
        // Opening a resource cannot be interrupted, so closing has to wait for it.
        opening: Effect.acquireRelease(cleaning.start, () => Effect.void),
        "timed out": Effect.never,
      }[state];
      const { events, release } = compose({
        dependency: {},
        dependent: {
          requires: "dependency",
          start,
          ...((state === "failed" || state === "timed out") && { cleanup: cleaning.start }),
        },
        unrelated: {},
      });
      await advance(state === "timed out" ? LIMIT : 0);
      release();
      await advance();
      // The unfinished cleanup holds up nothing but its own dependency.
      expect(stops(events)).toEqual(["stop:unrelated"]);
      cleaning.open();
      await advance();
      expect(stops(events)).toEqual(["stop:unrelated", "stop:dependent", "stop:dependency"]);
    },
  );

  it("closes a dependency after a dependent whose own start ends its owner", async () => {
    const slow = gate();
    let end = () => {};
    const { events, exits, release } = compose({
      slow: { start: slow.start },
      ending: { requires: "slow", start: Effect.sync(() => end()) },
    });
    end = release;
    slow.open();
    await advance();
    expect(stops(events)).toEqual(["stop:ending", "stop:slow"]);
    expect(exits["ending"]).toBe("Failure");
  });

  it("closes a dependency after a failed dependent whose finalizer ends the owner", async () => {
    const slow = gate();
    const cleaning = gate();
    let end = () => {};
    const { events, release } = compose({
      slow: { start: slow.start },
      failed: {
        requires: "slow",
        start: Effect.fail("broken"),
        cleanup: Effect.sync(() => end()).pipe(Effect.andThen(cleaning.start)),
      },
    });
    end = release;
    slow.open();
    await advance();
    expect(stops(events)).toEqual([]);
    cleaning.open();
    await advance();
    expect(stops(events)).toEqual(["stop:failed", "stop:slow"]);
  });

  it("closes a dependency only after a dependent that uses it optionally", async () => {
    const cleaning = gate();
    const { events, release } = compose({
      dependency: {},
      dependent: { optional: "dependency", cleanup: cleaning.start },
    });
    await advance();
    release();
    await advance();
    expect(stops(events)).toEqual([]);
    cleaning.open();
    await advance();
    expect(stops(events)).toEqual(["stop:dependent", "stop:dependency"]);
  });

  it.each(["failed", "cancelled", "started"] as const)(
    "logs a crashing finalizer of a %s provider once and still closes everything else",
    async (state) => {
      const start = {
        failed: Effect.fail("broken"),
        cancelled: Effect.never,
        started: Effect.void,
      };
      const { container, events, log } = compose({
        dependency: {},
        crashing: {
          requires: "dependency",
          start: start[state],
          cleanup: Effect.die("finalizer crashed"),
        },
        unrelated: {},
      });
      await advance();
      await expect(container.dispose()).resolves.toBeUndefined();
      expect(new Set(stops(events))).toEqual(new Set(["stop:dependency", "stop:unrelated"]));
      const reports = log.mock.calls.filter((entry) => JSON.stringify(entry).includes("crashing"));
      expect(reports).toHaveLength(1);
    },
  );

  it("does not hold up an optional dependent while a failed provider cleans up", async () => {
    const { call, answer } = compose({
      failed: { start: Effect.fail("broken"), cleanup: Effect.never },
      dependent: { optional: "failed" },
    });
    const pending = call("dependent");
    await advance();
    expect(pending.result).toEqual(answer("dependent"));
  });

  it("tells views that a started owner closed, and refuses a reply still on its way", async () => {
    const reply = gate();
    const { published, release, call } = compose({ slow: { reply: reply.start } });
    const pending = call("slow");
    await advance();
    expect(published).toEqual([0]);
    release();
    expect(published).toEqual([0, -1]);
    reply.open();
    await advance();
    expect(pending.result).toEqual(unavailable);
  });

  it("answers a call made just before its owner is retained, and refuses one that never is", async () => {
    const { container, release, call, answer } = compose({ good: {} });
    release();
    const never = call("good");
    await advance();
    expect(never.result).toEqual(unavailable);
    const early = call("good");
    container.retain(owner);
    await advance();
    expect(early.result).toEqual(answer("good"));
  });

  it("shares one start between concurrent first calls and views", async () => {
    const slow = gate();
    const { container, events, call, answer } = compose({ slow: { start: slow.start } });
    container.retain(owner);
    const calls = [call("slow"), call("slow")];
    slow.open();
    await advance();
    expect(calls.map(({ result }) => result)).toEqual([answer("slow"), answer("slow")]);
    expect(events).toEqual(["start:slow", "ready:slow"]);
  });
});
