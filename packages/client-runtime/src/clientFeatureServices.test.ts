import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FEATURE_PLUGIN_START_LIMIT_MS,
  FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
} from "@t3tools/contracts/plugins";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  defineFeatureService,
  FeatureServiceInvocation,
  FeatureServices,
  implementFeatureService,
  resolveFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import type * as Scope from "effect/Scope";
import { describe, expect, it, onTestFinished, rs } from "@rstest/core";

import { createClientServiceContainer, invokeClientService } from "./clientFeatureServices.ts";

/** When the host stops waiting for a start, and when it stops the start itself. */
const WAIT = FEATURE_PLUGIN_STARTUP_TIMEOUT_MS;
const LIMIT = FEATURE_PLUGIN_START_LIMIT_MS;
const service = (pluginId: string) =>
  defineFeatureService({
    id: `service/${pluginId}`,
    version: "1",
    scope: "thread",
    target: "native",
    input: Schema.String,
    output: Schema.String,
    error: Schema.String,
  });
/** A string whose decoding runs `during` first. */
const decodedWith = (during: Effect.Effect<void>) =>
  Schema.String.pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.checkEffect(() => Effect.as(during, undefined)),
      encode: SchemaGetter.passthrough(),
    }),
  );
const tokenOf = (pluginId: string) => {
  const { id, version, scope, target } = service(pluginId);
  return { id, version, scope, target };
};
const use = (pluginId: string) => ({
  localId: pluginId,
  token: tokenOf(pluginId),
  providers: [pluginId] as const,
});
const uses = (first: string, ...rest: ReadonlyArray<string>) =>
  [use(first), ...rest.map(use)] as const;
const ids = {
  environmentId: EnvironmentId.make("environment"),
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make("thread"),
};
const owner = { ...ids, session: {} };
const unavailable = { ok: false, code: "unavailable", retryable: false };

/** A start that finishes when the test opens it. */
function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { open: resolve, start: Effect.promise(() => promise) };
}

/** A start that calls another plugin's service, as that plugin `asking`, and records the result. */
const ask = <A, E, R>(
  results: unknown[],
  request: Effect.Effect<A, E, R | FeatureServiceInvocation>,
  scope: Partial<typeof ids> = {},
) =>
  request.pipe(
    Effect.provideService(FeatureServiceInvocation, {
      scope: { type: "thread", ...ids, ...scope },
      principal: { sessionId: "test" },
      pluginId: "asking",
      consumerPluginId: "asking",
    }),
    Effect.result,
    Effect.map((result) => void results.push(result)),
  );

interface Provider {
  readonly start?: Effect.Effect<void, string, Scope.Scope | FeatureServices>;
  /** Runs in the finalizer, before it records `stop`. */
  readonly cleanup?: Effect.Effect<void>;
  readonly reply?: Effect.Effect<void, string>;
  /** Runs while the provider decodes a caller's input. */
  readonly decoding?: Effect.Effect<void>;
  readonly requires?: string | readonly [string, ...string[]];
  readonly optional?: string;
  /** The host cannot withdraw it, as on web. */
  readonly permanent?: boolean;
}

/** Retains one owner. Every provider `x` also gets a consumer `x-user` that requires it. */
function compose(providers: Readonly<Record<string, Provider>>) {
  rs.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const log = rs.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => {
    rs.useRealTimers();
    log.mockRestore();
  });
  const events: string[] = [];
  const exits: Record<string, string> = {};
  const withdrawn = new Set<string>();
  const definitions = Object.entries(providers).flatMap(([pluginId, { requires, optional }]) => [
    {
      pluginId,
      providedServices: [{ localId: "serve", token: tokenOf(pluginId) }] as const,
      ...(requires && {
        requiredServices: typeof requires === "string" ? uses(requires) : uses(...requires),
      }),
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
      ...(!providers[pluginId]?.permanent && { isActive: () => !withdrawn.has(pluginId) }),
      services: plan.plugins.find((entry) => entry.pluginId === pluginId)!.services,
      implementations:
        providers[pluginId] === undefined
          ? []
          : [
              implementFeatureService({
                localId: "serve",
                definition: {
                  ...service(pluginId),
                  input: decodedWith(providers[pluginId]!.decoding ?? Effect.void),
                },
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
  const withdraw = (pluginId: string) => {
    withdrawn.add(pluginId);
    container.stopWithdrawn();
  };
  const call = (pluginId: string, caller = `${pluginId}-user`, definition = service(pluginId)) => {
    const state: { result: unknown } = { result: "pending" };
    void invokeClientService(
      container,
      {
        owner,
        pluginId: caller,
        principal: { sessionId: "test" },
        signal: new AbortController().signal,
      },
      pluginId,
      definition,
      "hi",
    ).then((result) => {
      state.result = result;
    });
    return state;
  };
  const answer = (pluginId: string) => ({ ok: true, value: `${pluginId}:hi` });
  return { container, events, exits, published, release, withdraw, call, answer, log };
}
const reports = (log: { readonly mock: { readonly calls: unknown[][] } }, text: string) =>
  log.mock.calls.filter((entry) => JSON.stringify(entry).includes(text));
const advance = (ms = 0) => rs.advanceTimersByTimeAsync(ms);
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

  it("goes on without a slow provider and its dependents, and stops it at the limit", async () => {
    const { container, events, call, answer, log } = compose({
      stuck: { start: Effect.never },
      middle: { requires: "stuck" },
      fallback: { optional: "stuck" },
    });
    const calls = [call("stuck"), call("middle")];
    const fallback = call("fallback");
    await advance(WAIT - 1);
    expect([...calls, fallback].map(({ result }) => result)).toEqual(Array(3).fill("pending"));
    expect(container.withheld(owner)).toEqual(new Set());
    await advance(1);
    expect(calls.map(({ result }) => result)).toEqual([unavailable, unavailable]);
    expect(fallback.result).toEqual(answer("fallback"));
    const withheld = new Set(["stuck-user", "middle", "middle-user"]);
    expect(container.withheld(owner)).toEqual(withheld);
    expect(container.blocked(owner)).toEqual(withheld);
    await advance(LIMIT - WAIT - 1);
    expect(events).toEqual(["start:stuck", "start:fallback", "ready:fallback"]);
    await advance(1);
    expect(events).toEqual(["start:stuck", "start:fallback", "ready:fallback", "stop:stuck"]);
    expect(container.withheld(owner)).toEqual(withheld);
    for (const text of ["is still starting", "did not start in time"]) {
      expect(reports(log, text)).toHaveLength(1);
      expect(JSON.stringify(reports(log, text))).toContain("stuck");
    }
  });

  it("starts a slow provider's dependents once it starts in the background", async () => {
    const slow = gate();
    const { container, events, published, call, answer } = compose({
      slow: { start: slow.start },
      middle: { requires: "slow" },
      last: { requires: "middle" },
    });
    const refused = ["slow", "middle", "last"].map((id) => call(id));
    await advance(WAIT);
    expect(refused.map(({ result }) => result)).toEqual([unavailable, unavailable, unavailable]);
    expect(container.withheld(owner)?.size).toBe(5);
    slow.open();
    await advance();
    // One start each, in order. A call that was already refused keeps its answer.
    expect(events).toEqual([
      "start:slow",
      "ready:slow",
      "start:middle",
      "ready:middle",
      "start:last",
      "ready:last",
    ]);
    expect(refused.map(({ result }) => result)).toEqual([unavailable, unavailable, unavailable]);
    expect(container.withheld(owner)).toEqual(new Set());
    expect(container.blocked(owner)).toEqual(new Set());
    expect(published.at(-1)).toBe(0);
    const again = ["slow", "middle", "last"].map((id) => call(id));
    await advance(LIMIT);
    expect(again.map(({ result }) => result)).toEqual(["slow", "middle", "last"].map(answer));
    expect(stops(events)).toEqual([]);
  });

  it.each([
    ["while the host still waits for it", 0],
    ["while it starts in the background", WAIT],
  ] as const)("ends a start whose plugin is withdrawn %s", async (_, after) => {
    const slow = gate();
    const { events, exits, withdraw, call } = compose({
      slow: { start: slow.start },
      dependent: { requires: "slow" },
    });
    const pending = call("slow");
    await advance(after);
    withdraw("slow");
    await advance();
    expect(pending.result).toEqual(unavailable);
    expect(exits).toEqual({ slow: "Failure" });
    slow.open();
    await advance(LIMIT);
    expect(events).toEqual(["start:slow", "stop:slow"]);
  });

  it("never starts a dependent that was withdrawn while its provider was still starting", async () => {
    const slow = gate();
    const { events, withdraw } = compose({
      slow: { start: slow.start },
      dependent: { requires: "slow" },
    });
    await advance(WAIT);
    withdraw("dependent");
    slow.open();
    await advance();
    expect(events).toEqual(["start:slow", "ready:slow"]);
  });

  it("starts a dependent after its dependency and does not count that wait", async () => {
    const slow = gate();
    const dependent = gate();
    const { events, call, answer } = compose({
      dependent: { requires: "slow", start: dependent.start },
      slow: { start: slow.start },
    });
    const pending = call("dependent");
    await advance(WAIT - 1);
    expect(events).toEqual(["start:slow"]);
    slow.open();
    await advance();
    expect(events).toEqual(["start:slow", "ready:slow", "start:dependent"]);
    await advance(WAIT - 1);
    dependent.open();
    await advance();
    expect(pending.result).toEqual(answer("dependent"));
  });

  it("releases what a provider opens after its start was stopped, and never uses it", async () => {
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
    await advance(LIMIT);
    expect(events).toEqual(["start:late", "stop:late"]);
    late.open();
    await advance();
    expect(opened).toEqual(["open", "close"]);
    expect(events).not.toContain("ready:late");
    const afterwards = call("late");
    await advance();
    expect(afterwards.result).toEqual(unavailable);
  });

  it.each([
    ["during startup", 0],
    ["while a provider starts in the background", WAIT],
  ] as const)(
    "closes an owner %s without starting or announcing anything more",
    async (_, after) => {
      const slow = gate();
      const { container, events, published, release, call, answer } = compose({
        slow: { start: slow.start },
        required: { requires: "slow" },
        // Later than this it has started without the slow one.
        ...(after === 0 && { optional: { optional: "slow" } }),
      });
      const pending = call("slow");
      await advance(after);
      published.length = 0;
      release();
      await advance();
      expect(pending.result).toEqual(unavailable);
      expect(events).toEqual(["start:slow", "stop:slow"]);
      expect(container.blocked(owner)).toBeNull();
      await advance(LIMIT);
      expect(events).toEqual(["start:slow", "stop:slow"]);
      expect(published).toEqual(after === 0 ? [] : [-1]);
      events.length = 0;
      container.retain(owner);
      const again = call("slow");
      slow.open();
      await advance();
      expect(again.result).toEqual(answer("slow"));
      // The first start was stopped, so only the second one gets this far.
      expect(events.filter((event) => event.endsWith(":slow"))).toEqual([
        "start:slow",
        "ready:slow",
      ]);
    },
  );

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

  it.each(["failed", "cancelled", "late", "opening", "timed out"] as const)(
    "closes a dependency only after its %s dependent finished cleaning up",
    async (state) => {
      const cleaning = gate();
      const start = {
        failed: Effect.fail("broken"),
        cancelled: Effect.never.pipe(Effect.onInterrupt(() => cleaning.start)),
        late: Effect.never.pipe(Effect.onInterrupt(() => cleaning.start)),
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
      await advance(state === "timed out" ? LIMIT : state === "late" ? WAIT : 0);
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
          // A plugin can put anything in the name of its own error.
          cleanup: Effect.die(Object.assign(new TypeError("crashed"), { name: "private data" })),
        },
        unrelated: {},
      });
      await advance();
      await expect(container.dispose()).resolves.toBeUndefined();
      expect(new Set(stops(events))).toEqual(new Set(["stop:dependency", "stop:unrelated"]));
      expect(reports(log, "crashing")).toHaveLength(1);
      expect(reports(log, "TypeError")).toHaveLength(1);
      expect(reports(log, "private data")).toEqual([]);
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

  it.each(["during", "after"])(
    "withdraws required consumers transitively %s acquisition and keeps optional consumers",
    async (when) => {
      const middle = gate();
      const { container, events, withdraw, call, answer } = compose({
        root: {},
        middle: { requires: "root", start: middle.start },
        leaf: { requires: "middle" },
        optional: { optional: "middle" },
      });
      await advance();
      expect(events).toContain("start:middle");
      if (when === "after") {
        middle.open();
        await advance();
        expect(events).toContain("ready:leaf");
      }
      const bound = container.bind(owner, "leaf");
      if (when === "after") expect(bound.isCurrent("middle")).toBe(true);
      withdraw("root");
      expect(bound.isCurrent("middle")).toBe(false);
      for (const id of ["middle", "leaf", "leaf-user"]) {
        expect(container.blocked(owner)).toContain(id);
        expect(container.withheld(owner)).toContain(id);
      }
      middle.open();
      const direct = call("middle", "leaf");
      const indirect = call("leaf");
      const optional = call("optional");
      await advance();
      expect(direct.result).toEqual(unavailable);
      expect(indirect.result).toEqual(unavailable);
      expect(optional.result).toEqual(answer("optional"));
      if (when === "during") {
        expect(events).toContain("stop:middle");
        expect(events).not.toContain("start:leaf");
      }
      await container.dispose();
    },
  );

  it("never starts a dependent whose other provider was withdrawn meanwhile", async () => {
    const slow = gate();
    const { container, events, withdraw, call } = compose({
      ready: {},
      slow: { start: slow.start },
      dependent: { requires: ["ready", "slow"] },
    });
    await advance(WAIT);
    withdraw("ready");
    slow.open();
    await advance();
    expect(events).toEqual(["start:ready", "ready:ready", "start:slow", "ready:slow"]);
    expect(container.withheld(owner)).toContain("dependent");
    // Its other provider works, but a withheld plugin gets none of its services.
    const refused = call("slow", "dependent");
    await advance();
    expect(refused.result).toEqual(unavailable);
  });

  it.each(["before", "after"] as const)(
    "answers callers at once when a waiting plugin is withdrawn %s its view opens",
    async (when) => {
      const unrelated = gate();
      const { container, events, release, withdraw, call } = compose({
        slow: { start: Effect.never },
        waiting: { requires: "slow" },
        unrelated: { permanent: true, start: unrelated.start },
      });
      if (when === "before") {
        release();
        withdraw("waiting");
        container.retain(owner);
        events.length = 0;
      }
      const pending = call("waiting");
      if (when === "after") withdraw("waiting");
      await advance();
      expect(pending.result).toEqual(unavailable);
      expect(container.withheld(owner)).toEqual(new Set(["waiting-user"]));
      unrelated.open();
      await advance(LIMIT);
      expect(events).not.toContain("start:waiting");
      // Withdrawing one plugin does not end the start of one that cannot be withdrawn.
      expect(events).toContain("ready:unrelated");
    },
  );

  it("closes a provider that is withdrawn by its own start", async () => {
    let end = () => {};
    const slow = gate();
    const { events, exits, withdraw } = compose({
      slow: { start: slow.start },
      ending: { requires: "slow", start: Effect.sync(() => end()) },
    });
    end = () => withdraw("ending");
    slow.open();
    await advance();
    expect(stops(events)).toEqual(["stop:ending"]);
    expect(exits["ending"]).toBe("Failure");
  });

  it.each([
    ["answers", Effect.void, "unavailable"],
    ["fails", Effect.fail("broken"), "provider-error"],
  ] as const)(
    "refuses the reply of a provider that was withdrawn before it %s",
    async (_, end, reason) => {
      const reply = gate();
      const results: unknown[] = [];
      const { withdraw, call } = compose({
        slow: { reply: Effect.andThen(reply.start, end) },
        asking: {
          optional: "slow",
          // The bare binding, as a plugin built with an SDK that does not check again itself.
          start: ask(
            results,
            Effect.flatMap(FeatureServices, (services) =>
              services.resolve("slow", tokenOf("slow")),
            ).pipe(
              Effect.flatMap((binding) =>
                binding.status === "bound" ? binding.invoke("hi") : Effect.succeed("absent"),
              ),
            ),
          ),
        },
      });
      const pending = call("slow");
      await advance();
      withdraw("slow");
      reply.open();
      await advance();
      expect(pending.result).toEqual(unavailable);
      expect(results).toMatchObject([{ failure: { reason } }]);
    },
  );

  it("refuses a call whose scope is not its owner's before the provider sees it", async () => {
    const results: unknown[] = [];
    const ran: string[] = [];
    const request = Effect.flatMap(FeatureServices, (services) =>
      services.resolve("provider", tokenOf("provider")),
    ).pipe(
      Effect.flatMap((binding) =>
        binding.status === "bound" ? binding.invoke("hi") : Effect.succeed("absent"),
      ),
    );
    const scopes = [
      { threadId: ThreadId.make("other-thread") },
      { projectId: ProjectId.make("other-project") },
      { environmentId: EnvironmentId.make("other-environment") },
      {},
    ];
    compose({
      provider: {
        decoding: Effect.sync(() => ran.push("decode")),
        reply: Effect.sync(() => ran.push("handle")),
      },
      asking: {
        requires: "provider",
        start: Effect.forEach(scopes, (scope) => ask(results, request, scope), { discard: true }),
      },
    });
    await advance();
    const refused = { failure: { reason: "unavailable" } };
    expect(results).toMatchObject([refused, refused, refused, { success: "provider:hi" }]);
    expect(ran).toEqual(["decode", "handle"]);
  });

  it("refuses an answer from another plugin that was withdrawn while it was decoded", async () => {
    const decoding = gate();
    const results: unknown[] = [];
    const definition = { ...service("slow"), output: decodedWith(decoding.start) };
    const { withdraw } = compose({
      slow: {},
      asking: {
        optional: "slow",
        start: ask(
          results,
          resolveFeatureService("slow", definition).pipe(
            Effect.flatMap((binding) =>
              binding.status === "bound" ? binding.invoke("hi") : Effect.succeed("absent"),
            ),
          ),
        ),
      },
    });
    await advance();
    expect(results).toEqual([]);
    withdraw("slow");
    decoding.open();
    await advance();
    expect(results).toMatchObject([{ failure: { reason: "unavailable" } }]);
  });

  it("answers at once and stays quiet when a view closes over a start that cannot stop", async () => {
    const { release, call, log } = compose({
      stubborn: { start: Effect.uninterruptible(Effect.never) },
    });
    const pending = call("stubborn");
    await advance();
    release();
    await advance();
    expect(pending.result).toEqual(unavailable);
    await advance(LIMIT);
    expect(reports(log, "stubborn")).toEqual([]);
  });

  it.each([
    ["its clean-up crashes", "while its view closes", 0],
    ["its clean-up crashes", "at the limit", LIMIT],
    ["a resource that arrives late crashes", "at the limit", LIMIT],
  ] as const)("logs it once when %s after a start is stopped %s", async (what, _, after) => {
    const late = gate();
    const { release, log } = compose({
      crashing: {
        start:
          what === "its clean-up crashes"
            ? Effect.never.pipe(Effect.ensuring(Effect.die("crashed")))
            : Effect.acquireRelease(late.start, () => Effect.die("crashed")),
      },
    });
    await advance(after);
    if (after === 0) release();
    late.open();
    await advance();
    expect(reports(log, "did not close cleanly")).toHaveLength(1);
    expect(JSON.stringify(reports(log, "did not close cleanly"))).toContain("crashing");
  });

  it("logs a crashing finalizer even when the stopped start never ends", async () => {
    const { log } = compose({
      stubborn: {
        start: Effect.uninterruptible(Effect.never),
        cleanup: Effect.die("finalizer crashed"),
      },
    });
    await advance(LIMIT);
    expect(reports(log, "did not close cleanly")).toHaveLength(1);
  });

  it("does not report a start that crashed by itself as one that closed badly", async () => {
    const { log } = compose({ broken: { start: Effect.die("factory crashed") } });
    await advance(LIMIT);
    expect(reports(log, "did not close cleanly")).toEqual([]);
  });

  it("closes a second view once and in order when a finalizer ends it during dispose", async () => {
    const cleaning = gate();
    let end = () => {};
    const { container, events } = compose({
      dependency: {},
      dependent: {
        requires: "dependency",
        cleanup: Effect.suspend(() => {
          const first = !events.includes("cleaning");
          events.push("cleaning");
          if (!first) return cleaning.start;
          end();
          return Effect.void;
        }),
      },
    });
    end = container.retain({ ...owner, session: {} });
    await advance();
    events.length = 0;
    let disposed = false;
    void container.dispose().then(() => (disposed = true));
    await advance();
    // The first view is closed. The second still cleans up its dependent.
    expect(stops(events)).toEqual(["stop:dependent", "stop:dependency"]);
    expect(disposed).toBe(false);
    cleaning.open();
    await advance();
    expect(stops(events)).toEqual([
      "stop:dependent",
      "stop:dependency",
      "stop:dependent",
      "stop:dependency",
    ]);
    expect(disposed).toBe(true);
  });

  it.each(["before", "after"] as const)(
    "closes a view once, and waits for it in dispose, when it is released %s",
    async (when) => {
      const cleaning = gate();
      const { container, events, release } = compose({
        dependency: {},
        dependent: { requires: "dependency", cleanup: cleaning.start },
      });
      await advance();
      if (when === "before") release();
      let disposed = false;
      void container.dispose().then(() => (disposed = true));
      release();
      await advance();
      expect(stops(events)).toEqual([]);
      expect(disposed).toBe(false);
      cleaning.open();
      await advance();
      expect(stops(events)).toEqual(["stop:dependent", "stop:dependency"]);
      expect(disposed).toBe(true);
    },
  );

  it.each([
    ["required", "starts"],
    ["required", "is withdrawn too"],
    ["dependent", "starts"],
  ] as const)(
    "never starts a dependent if the %s plugin is withdrawn before an optional one %s",
    async (gone, end) => {
      const slow = gate();
      const { events, withdraw } = compose({
        stuck: { start: Effect.never },
        required: {},
        slow: end === "starts" ? { start: slow.start } : { requires: "stuck" },
        dependent: { requires: "required", optional: "slow" },
      });
      await advance();
      withdraw(gone);
      if (end === "starts") slow.open();
      else withdraw("slow");
      await advance(LIMIT);
      expect(events).toContain("ready:required");
      expect(events).not.toContain("start:dependent");
    },
  );

  it.each([0, WAIT])(
    "keeps a plugin blocked that is withdrawn after %i ms of waiting",
    async (ms) => {
      const slow = gate();
      const { container, withdraw, call } = compose({
        slow: { start: slow.start },
        dependent: { requires: "slow" },
      });
      await advance(ms);
      withdraw("dependent");
      slow.open();
      await advance();
      expect(container.withheld(owner)).toContain("dependent");
      expect(container.blocked(owner)).toContain("dependent");
      const refused = call("slow", "dependent");
      await advance();
      expect(refused.result).toEqual(unavailable);
    },
  );

  it("never runs a withdrawn provider's code for a call", async () => {
    const decoding = gate();
    const ran: string[] = [];
    const { withdraw, call } = compose({
      provider: {
        decoding: Effect.andThen(
          Effect.sync(() => ran.push("decode")),
          decoding.start,
        ),
        reply: Effect.sync(() => ran.push("handle")),
      },
    });
    await advance();
    const during = call("provider");
    await advance();
    withdraw("provider");
    const after = call("provider");
    await advance();
    expect(after.result).toEqual(unavailable);
    decoding.open();
    await advance();
    expect(during.result).toEqual(unavailable);
    expect(ran).toEqual(["decode"]);
  });

  it.each(["answer", "error"] as const)(
    "refuses an %s whose provider is withdrawn just before the caller gets it",
    async (kind) => {
      const { withdraw, call } = compose({
        provider: kind === "answer" ? {} : { reply: Effect.fail("broken") },
      });
      await advance();
      // The rest of the call runs before this microtask, and the caller continues after it.
      const lastMoment = decodedWith(Effect.sync(() => queueMicrotask(() => withdraw("provider"))));
      const pending = call("provider", undefined, {
        ...service("provider"),
        [kind === "answer" ? "output" : "error"]: lastMoment,
      });
      await advance();
      expect(pending.result).toEqual(unavailable);
    },
  );

  it.each(["listener", "finalizer"] as const)(
    "waits in dispose for the closing view whose %s calls it",
    async (from) => {
      const cleaning = gate();
      let disposed: boolean | undefined;
      const dispose = () => {
        if (disposed !== undefined) return;
        disposed = false;
        void container.dispose().then(() => (disposed = true));
      };
      const { container, events, release } = compose({
        dependency: {},
        dependent: {
          requires: "dependency",
          cleanup: Effect.suspend(() => {
            if (from === "finalizer") dispose();
            return cleaning.start;
          }),
        },
      });
      await advance();
      if (from === "listener") container.subscribe(dispose);
      release();
      await advance();
      expect(disposed).toBe(false);
      cleaning.open();
      await advance();
      expect(disposed).toBe(true);
      expect(stops(events)).toEqual(["stop:dependent", "stop:dependency"]);
    },
  );

  it("starts nothing for a view that opens after dispose", async () => {
    const { container, events } = compose({ provider: {} });
    await advance();
    await container.dispose();
    events.length = 0;
    container.retain(owner)();
    container.retain({ ...owner, session: {} });
    await advance();
    expect(events).toEqual([]);
    expect(container.blocked(owner)).toBeNull();
  });

  it("closes a view and tells every listener when one of them throws", async () => {
    const cleaning = gate();
    const { container, events, published, release, log } = compose({
      dependency: {},
      dependent: { requires: "dependency", cleanup: cleaning.start },
    });
    await advance();
    container.subscribe(() => {
      throw new TypeError("listener crashed");
    });
    let told = 0;
    container.subscribe(() => told++);
    published.length = 0;
    release();
    let disposed = false;
    void container.dispose().then(() => (disposed = true));
    await advance();
    expect([published, told]).toEqual([[-1], 1]);
    expect(disposed).toBe(false);
    cleaning.open();
    await advance();
    expect(stops(events)).toEqual(["stop:dependent", "stop:dependency"]);
    expect(disposed).toBe(true);
    expect(reports(log, "listener crashed")).toEqual([]);
    expect(reports(log, "TypeError")).toHaveLength(1);
  });
});
