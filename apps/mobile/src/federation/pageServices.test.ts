import { FEATURE_PLUGIN_STARTUP_TIMEOUT_MS } from "@t3tools/contracts/plugins";
import { defineNativePlugin } from "@t3tools/plugin-api/native";
import {
  NATIVE_PLUGIN_CAPABILITIES,
  type NativeHostCompatibility,
  type NativePageTarget,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";
import {
  FeatureServiceInvocation,
  defineFeatureService,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { describe, expect, it, onTestFinished, rs } from "@rstest/core";

import { initializeNativePluginRuntime } from "./nativeLoader";
import { createNativePageSession } from "./pageController";

const identity = { react: {}, reactNative: {}, effect: {} };
const host: NativeHostCompatibility = {
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.88.1",
  effectVersion: "4.1.6",
  runtimeVersion: "binary-v1",
  platform: "ios",
  capabilities: NATIVE_PLUGIN_CAPABILITIES,
};
// A transforming codec shows that values cross the provider boundary encoded.
const notes = defineFeatureService({
  id: "example/notes",
  version: "1",
  scope: "thread",
  target: "native",
  input: Schema.NumberFromString,
  output: Schema.Struct({ next: Schema.NumberFromString, scope: Schema.Unknown }),
  error: Schema.Never,
});
const { id, version, scope, target } = notes;
const token = { id, version, scope, target };
const provider: NativePluginRelease = {
  format: 2,
  pluginId: "example/provider",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.88.1",
  effectVersion: "4.1.6",
  runtimeVersion: "binary-v1",
  platforms: ["ios"],
  requiredCapabilities: [],
  pages: [],
  providedServices: [{ localId: "notes", token }],
  artifact: {
    entry: "https://plugins.example/provider/mf-manifest.json",
    expose: "./native",
    container: "native_provider",
  },
};
const { providedServices: _provided, ...shared } = provider;
const consumer: NativePluginRelease = {
  ...shared,
  pluginId: "example/consumer",
  pages: [{ localId: "notes", title: "Notes", presentation: "page", locations: ["settings"] }],
  requiredServices: [{ localId: "notes", token, providers: [provider.pluginId] }],
  artifact: { ...provider.artifact, container: "native_consumer" },
};
const plain: NativePluginRelease = {
  ...shared,
  format: 1,
  pluginId: "example/plain",
  pages: consumer.pages,
  artifact: { ...provider.artifact, container: "native_plain" },
};
const threadA = { environmentId: "env", projectId: "project", threadId: "thread-a" };
/** The provider holds this call's reply until the test releases it. */
const HELD = 0;

/** A broken guard leaves these pending. Fail in about a second, not at the project's test limit. */
async function settled<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  await rs.waitFor(() => expect(done, "still pending").toBe(true));
  return promise;
}

function compose(
  options: {
    readonly releases?: ReadonlyArray<NativePluginRelease>;
    readonly disabled?: string;
    readonly capabilities?: readonly string[];
    readonly start?: Effect.Effect<void, string>;
    readonly load?: (release: NativePluginRelease) => Promise<void>;
    readonly omitImplementation?: boolean;
  } = {},
) {
  const events: string[] = [];
  const holding = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let instances = 0;
  const implementation = implementFeatureService({
    localId: "notes",
    definition: notes,
    acquire: Effect.gen(function* () {
      const instance = ++instances;
      events.push(`start:${instance}`);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          events.push(`stop:${instance}`);
          closed.resolve();
        }),
      );
      yield* options.start ?? Effect.void;
      return (value: number) =>
        Effect.gen(function* () {
          const invocation = yield* FeatureServiceInvocation;
          if (value === HELD) {
            holding.resolve();
            yield* Effect.promise(() => reply.promise).pipe(
              Effect.onInterrupt(() => Effect.sync(() => events.push("interrupted"))),
            );
          }
          return { next: value + 1, scope: invocation.scope };
        });
    }),
  });
  const warn = rs.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const load = rs.fn(async (release: NativePluginRelease) => {
    await options.load?.(release);
    return {
      nativePlugin: defineNativePlugin(
        release,
        release.pages.map(({ localId }) => ({ localId, Component: () => null })),
        identity,
        release.providedServices && !options.omitImplementation ? [implementation] : [],
      ),
    };
  });
  const runtime = initializeNativePluginRuntime(
    {
      format: 1,
      plugins: (options.releases ?? [consumer, provider]).map((release) => ({
        enabled: release.pluginId !== options.disabled,
        release,
      })),
    },
    { ...host, capabilities: options.capabilities ?? host.capabilities },
    identity,
    load,
  );
  const page = (pluginId: string) =>
    runtime.registry.getSnapshot().find(({ release }) => release.pluginId === pluginId)!;
  const open = (
    route: Omit<NativePageTarget, "pluginId" | "pageId"> = threadA,
    {
      pluginId,
      isCurrent,
    }: { readonly pluginId?: string; readonly isCurrent?: () => boolean } = {},
  ) => {
    const entry = page(pluginId ?? consumer.pluginId);
    const closing = new Set<() => void>();
    const session = createNativePageSession({
      entry,
      target: { pluginId: entry.release.pluginId, pageId: "notes", ...route },
      registry: runtime.registry,
      services: {
        container: runtime.services,
        subscribeClose: (listener) => {
          closing.add(listener);
          return () => closing.delete(listener);
        },
      },
      isCurrent: isCurrent ?? (() => true),
      open: () => true,
      back: () => close(),
    });
    const close = () => {
      for (const listener of closing) listener();
    };
    return { session, closing, close, call: session.controller.service };
  };
  return { runtime, events, holding, reply, closed, warn, load, page, open };
}

const cancelled = { ok: false, code: "cancelled", retryable: false };
const unavailable = { ok: false, code: "unavailable", retryable: false };

describe("native page services", () => {
  it("runs calls in the page's own scope and shares a provider until its last page closes", async () => {
    const { runtime, events, closed, open } = compose();
    await runtime.ready;
    const first = open();
    const second = open();
    const otherThread = { ...threadA, threadId: "thread-b" };
    // Another machine can hold the same project and thread ids.
    const otherEnvironment = { ...threadA, environmentId: "env-b" };
    const answer = (route: typeof threadA) => ({
      ok: true,
      value: { next: 42, scope: { type: "thread", ...route } },
    });
    expect(await first.call("notes", notes, 41)).toEqual(answer(threadA));
    expect(await second.call("notes", notes, 41)).toEqual(answer(threadA));
    for (const route of [otherThread, otherEnvironment])
      expect(await open(route).call("notes", notes, 41)).toEqual(answer(route));
    expect(events).toEqual(["start:1", "start:2", "start:3"]);
    first.session.dispose();
    expect(first.closing.size).toBe(0);
    expect(await settled(first.call("notes", notes, 41))).toEqual(cancelled);
    expect(await second.call("notes", notes, 41)).toEqual(answer(threadA));
    second.session.dispose();
    await settled(closed.promise);
    expect(events).toEqual(["start:1", "start:2", "start:3", "stop:1"]);
    runtime.dispose();
  });

  it.each(["page", "back", "route", "release", "selection"] as const)(
    "cancels a running call and closes its provider when the %s ends",
    async (ending) => {
      const { runtime, events, holding, closed, open } = compose();
      await runtime.ready;
      const { session, close, call } = open();
      const pending = call("notes", notes, HELD);
      await settled(holding.promise);
      if (ending === "page") session.dispose();
      if (ending === "back") session.controller.back();
      if (ending === "route") close();
      if (ending === "release") runtime.registry.markUnavailable(consumer.pluginId);
      if (ending === "selection") runtime.dispose();
      expect(await settled(pending)).toEqual(cancelled);
      await settled(closed.promise);
      expect(events).toEqual(["start:1", "interrupted", "stop:1"]);
      expect(await settled(call("notes", notes, 41))).toEqual(cancelled);
      runtime.dispose();
    },
  );

  it.each([
    ["its provider is withdrawn", unavailable],
    ["the host replaces its registry", cancelled],
  ] as const)("drops a reply that arrives after %s", async (change, refusal) => {
    const { runtime, holding, reply, open } = compose();
    await runtime.ready;
    let current = true;
    const { call } = open(threadA, { isCurrent: () => current });
    const pending = call("notes", notes, HELD);
    await settled(holding.promise);
    if (refusal === unavailable) runtime.registry.markUnavailable(provider.pluginId);
    else current = false;
    reply.resolve();
    expect(await settled(pending), change).toEqual(refusal);
    expect(await settled(call("notes", notes, 41)), change).toEqual(refusal);
    runtime.dispose();
  });

  it("refuses an answer whose provider is withdrawn while the page decodes it", async () => {
    const { runtime, open } = compose();
    await runtime.ready;
    const decoding = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const slow = {
      ...notes,
      output: Schema.Struct({
        scope: Schema.Unknown,
        next: Schema.NumberFromString.pipe(
          Schema.decode({
            decode: SchemaGetter.transformEffect((value: number) =>
              Effect.promise(() => {
                decoding.resolve();
                return gate.promise;
              }).pipe(Effect.as(value)),
            ),
            encode: SchemaGetter.passthrough(),
          }),
        ),
      }),
    };
    const pending = open().call("notes", slow, 41);
    await settled(decoding.promise);
    runtime.registry.markUnavailable(provider.pluginId);
    gate.resolve();
    expect(await settled(pending)).toEqual(unavailable);
    runtime.dispose();
  });

  it("aborts one caller without cancelling another that waits for the same provider", async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { runtime, events, open } = compose({
      start: Effect.promise(() => {
        started.resolve();
        return gate.promise;
      }),
    });
    await runtime.ready;
    const { session, call } = open();
    const abort = new AbortController();
    const aborted = call("notes", notes, 1, { signal: abort.signal });
    const kept = call("notes", notes, 41);
    await settled(started.promise);
    abort.abort();
    expect(await settled(aborted)).toEqual(cancelled);
    gate.resolve();
    expect(await settled(kept)).toMatchObject({ ok: true, value: { next: 42 } });
    expect(await call("notes", notes, 41, { signal: abort.signal })).toEqual(cancelled);
    expect(events).toEqual(["start:1"]);
    session.dispose();
    runtime.dispose();
  });

  it("settles calls and closes a provider that is still starting when its page closes", async () => {
    const started = Promise.withResolvers<void>();
    const { runtime, events, closed, open } = compose({
      start: Effect.suspend(() => {
        started.resolve();
        return Effect.never;
      }),
    });
    await runtime.ready;
    const { session, call } = open();
    const pending = call("notes", notes, 41);
    await settled(started.promise);
    session.dispose();
    expect(await settled(pending)).toEqual(cancelled);
    await settled(closed.promise);
    expect(events).toEqual(["start:1", "stop:1"]);
    runtime.dispose();
  });

  it("adds a provider that starts late to a page that is already open", async () => {
    const slow = Promise.withResolvers<void>();
    const { runtime, events, open } = compose({ start: Effect.promise(() => slow.promise) });
    await runtime.ready;
    rs.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      rs.useRealTimers();
    });
    const { session, call } = open();
    const early = call("notes", notes, 41);
    await rs.advanceTimersByTimeAsync(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
    expect(await early).toEqual(unavailable);
    slow.resolve();
    await rs.advanceTimersByTimeAsync(0);
    expect(await call("notes", notes, 41)).toMatchObject({ ok: true, value: { next: 42 } });
    expect(events).toEqual(["start:1"]);
    session.dispose();
    runtime.dispose();
  });

  it("ends the start of a provider that is withdrawn meanwhile", async () => {
    const started = Promise.withResolvers<void>();
    const { runtime, events, closed, open } = compose({
      start: Effect.suspend(() => {
        started.resolve();
        return Effect.never;
      }),
    });
    await runtime.ready;
    const pending = open().call("notes", notes, 41);
    await settled(started.promise);
    runtime.registry.markUnavailable(provider.pluginId);
    expect(await settled(pending)).toEqual(unavailable);
    await settled(closed.promise);
    expect(events).toEqual(["start:1", "stop:1"]);
    runtime.dispose();
  });

  it("answers unavailable when a provider fails to start", async () => {
    const { runtime, open } = compose({ start: Effect.fail("broken") });
    await runtime.ready;
    expect(await open().call("notes", notes, 41)).toEqual(unavailable);
    runtime.dispose();
  });

  it("refuses calls the route's scope or the release's declarations do not cover", async () => {
    const { runtime, events, open } = compose({ releases: [consumer, provider, plain] });
    await runtime.ready;
    const undeclared = open(threadA, { pluginId: plain.pluginId });
    expect(await undeclared.call("notes", notes, 41)).toEqual(unavailable);
    for (const route of [{}, { environmentId: "env", threadId: "thread-a" }])
      expect(await open(route).call("notes", notes, 41)).toMatchObject({ code: "invalid-scope" });
    expect(events).toEqual([]);
    const project = open({ environmentId: "env", projectId: "project" });
    expect(await project.call("notes", notes, 41)).toMatchObject({ code: "incompatible" });
    const thread = open();
    expect(await thread.call("other", notes, 41)).toEqual(unavailable);
    expect(await thread.call("notes", { ...notes, target: "web" }, 41)).toMatchObject({
      code: "incompatible",
    });
    runtime.dispose();
  });
});

describe("native service admission", () => {
  it("refuses a release that needs services on a binary without them, and keeps the others", async () => {
    const { runtime, warn, load, page } = compose({
      releases: [consumer, provider, plain],
      capabilities: host.capabilities.filter((capability) => capability !== "services.scoped.v1"),
    });
    await runtime.ready;
    expect(page(consumer.pluginId).status).toBe("unavailable");
    expect(page(plain.pluginId).status).toBe("available");
    expect(load.mock.calls.map(([release]) => release.pluginId)).toEqual([plain.pluginId]);
    expect(warn.mock.calls.flat().join("\n")).toContain(
      "example/consumer is unavailable: Native plugin requires an unavailable installed capability: services.scoped.v1.",
    );
    runtime.dispose();
  });

  it.each([
    ["missing", "missing-service:notes"],
    ["disabled", "missing-service:notes"],
    ["unloadable", "missing-service:notes"],
    ["exporting the wrong services", "unavailable-provider:notes"],
  ] as const)(
    "shows a page as unavailable when its required provider is %s",
    async (state, reason) => {
      const { runtime, warn, page } = compose({
        releases: state === "missing" ? [consumer] : [consumer, provider],
        ...(state === "disabled" ? { disabled: provider.pluginId } : {}),
        omitImplementation: state === "exporting the wrong services",
        load: async (release) => {
          if (state === "unloadable" && release.pluginId === provider.pluginId)
            throw new Error("offline");
        },
      });
      await runtime.ready;
      expect(page(consumer.pluginId)).toMatchObject({ status: "unavailable" });
      expect(warn).toHaveBeenCalledWith(`Native plugin example/consumer is unavailable: ${reason}`);
      runtime.dispose();
    },
  );

  it("keeps a page loading until its provider settles, without delaying other plugins", async () => {
    const gate = Promise.withResolvers<void>();
    const { runtime, page } = compose({
      releases: [consumer, provider, plain],
      load: (release) =>
        release.pluginId === provider.pluginId ? gate.promise : Promise.resolve(),
    });
    await rs.waitFor(() => expect(page(plain.pluginId).status).toBe("available"));
    expect(page(consumer.pluginId).status).toBe("loading");
    gate.resolve();
    await runtime.ready;
    expect(page(consumer.pluginId).status).toBe("available");
    runtime.dispose();
  });
});
