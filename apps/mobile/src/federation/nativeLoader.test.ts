import { it as effectIt } from "@effect/vitest";
import { defineNativePlugin } from "@t3tools/plugin-api/native";
import {
  NATIVE_PLUGIN_CAPABILITIES,
  type NativeHostCompatibility,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  defineFeatureService,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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
const release: NativePluginRelease = {
  format: 1,
  pluginId: "example/native",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.88.1",
  effectVersion: "4.1.6",
  runtimeVersion: "binary-v1",
  platforms: ["ios"],
  requiredCapabilities: [],
  pages: [{ localId: "notes", title: "Notes", presentation: "page", locations: ["settings"] }],
  artifact: {
    entry: "https://plugins.example/native/mf-manifest.json",
    expose: "./native",
    container: "native_notes",
  },
};
const selected = (enabled = true) => ({ format: 1, plugins: [{ enabled, release }] });
const remote = () => ({
  nativePlugin: defineNativePlugin(
    release,
    [{ localId: "notes", Component: () => null }],
    identity,
  ),
});

async function nativeServicesFixture(gate: Effect.Effect<void> = Effect.void) {
  const definition = defineFeatureService({
    id: "example/native-notes",
    version: "1",
    target: "native",
    scope: "thread",
    input: Schema.NumberFromString,
    output: Schema.Struct({ value: Schema.NumberFromString, threadId: Schema.String }),
    error: Schema.String,
  });
  const token = {
    id: definition.id,
    version: definition.version,
    target: definition.target,
    scope: definition.scope,
  };
  const provider: NativePluginRelease = {
    ...release,
    format: 2,
    pluginId: "example/native-services",
    pages: [],
    providedServices: [{ localId: "notes", token }],
    artifact: { ...release.artifact, container: "native_services" },
  };
  const consumer: NativePluginRelease = {
    ...release,
    format: 2,
    requiredServices: [{ localId: "notes", token, providers: [provider.pluginId] }],
  };
  let acquired = 0;
  let finalized = 0;
  const closed = Promise.withResolvers<void>();
  const implementation = implementFeatureService({
    localId: "notes",
    definition,
    acquire: Effect.gen(function* () {
      acquired++;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          finalized++;
          closed.resolve();
        }),
      );
      yield* gate;
      return (value: number) =>
        Effect.gen(function* () {
          const invocation = yield* FeatureServiceInvocation;
          if (invocation.scope.type !== "thread")
            return yield* new FeatureServiceError({ reason: "incompatible" });
          return { value: value + 1, threadId: invocation.scope.threadId };
        });
    }),
  });
  const runtime = initializeNativePluginRuntime(
    {
      format: 1,
      plugins: [
        { enabled: true, release: consumer },
        { enabled: true, release: provider },
      ],
    },
    host,
    identity,
    async (selected) => ({
      nativePlugin: defineNativePlugin(
        selected,
        selected.pages.map(({ localId }) => ({ localId, Component: () => null })),
        identity,
        selected.pluginId === provider.pluginId ? [implementation] : [],
      ),
    }),
  );
  await runtime.ready;
  const entry = runtime.registry.getSnapshot()[0]!;
  expect(entry.status).toBe("available");
  const mount = (services = runtime.services) =>
    createNativePageSession({
      entry,
      target: {
        pluginId: consumer.pluginId,
        pageId: "notes",
        environmentId: "env",
        projectId: "project",
        threadId: "thread",
      },
      registry: runtime.registry,
      services,
      isCurrent: () => true,
      open: () => true,
      back: () => {},
      composer: { canInsert: false, insert: () => false, dispose: () => {} },
    });
  return {
    runtime,
    definition,
    mount,
    closed,
    acquired: () => acquired,
    finalized: () => finalized,
  };
}

describe("native artifact loading", () => {
  it("shares declared native services within a route scope and closes the last lease", async () => {
    const { runtime, definition, mount, closed, acquired, finalized } =
      await nativeServicesFixture();
    const first = mount();
    const second = mount();
    expect(await first.controller.service("notes", definition, 41)).toEqual({
      ok: true,
      value: { value: 42, threadId: "thread" },
    });
    expect(await second.controller.service("notes", definition, 1)).toEqual({
      ok: true,
      value: { value: 2, threadId: "thread" },
    });
    expect(acquired()).toBe(1);
    first.dispose();
    expect(finalized()).toBe(0);
    expect(await first.controller.service("notes", definition, 1)).toMatchObject({
      ok: false,
      code: "cancelled",
    });
    expect(await second.controller.service("undeclared", definition, 1)).toMatchObject({
      ok: false,
    });
    second.dispose();
    await closed.promise;
    expect(finalized()).toBe(1);
    runtime.dispose();
  });

  effectIt.effect(
    "cancels one caller waiting for acquisition without cancelling the page's other callers",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<void>();
        const fixture = yield* Effect.promise(() =>
          nativeServicesFixture(
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(ready))),
          ),
        );
        const page = fixture.mount();
        // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Exercise the caller-owned AbortSignal at the native Promise API boundary.
        const abort = new AbortController();
        const cancelled = page.controller.service("notes", fixture.definition, 1, {
          signal: abort.signal,
        });
        yield* Deferred.await(entered);
        abort.abort();
        expect(yield* Effect.promise(() => cancelled)).toEqual({
          ok: false,
          code: "cancelled",
          retryable: false,
        });
        expect(fixture.finalized()).toBe(0);
        const retained = page.controller.service("notes", fixture.definition, 41);
        yield* Deferred.succeed(ready, undefined);
        expect(yield* Effect.promise(() => retained)).toEqual({
          ok: true,
          value: { value: 42, threadId: "thread" },
        });
        expect(fixture.acquired()).toBe(1);
        page.dispose();
        yield* Effect.promise(() => fixture.closed.promise);
        expect(fixture.finalized()).toBe(1);
        fixture.runtime.dispose();
      }),
  );

  it("settles a disposed page's service call before a pending container becomes available", async () => {
    const fixture = await nativeServicesFixture();
    const container = Promise.withResolvers<Awaited<typeof fixture.runtime.services>>();
    const page = fixture.mount(container.promise);
    const pending = page.controller.service("notes", fixture.definition, 1);
    page.dispose();
    expect(await pending).toEqual({ ok: false, code: "cancelled", retryable: false });
    expect(fixture.acquired()).toBe(0);
    container.resolve(await fixture.runtime.services);
    await container.promise;
    expect(fixture.acquired()).toBe(0);
    fixture.runtime.dispose();
  });

  it("requires installed service capability and propagates missing native dependencies", async () => {
    const token = {
      id: "example/notes",
      version: "1",
      scope: "thread" as const,
      target: "native" as const,
    };
    const consumer: NativePluginRelease = {
      ...release,
      format: 2,
      requiredServices: [{ localId: "notes", token, providers: ["missing/native"] }],
    };
    const load = vi.fn(async (selected: NativePluginRelease) => ({
      nativePlugin: defineNativePlugin(
        selected,
        [{ localId: "notes", Component: () => null }],
        identity,
      ),
    }));
    const unavailable = initializeNativePluginRuntime(
      { format: 1, plugins: [{ enabled: true, release: consumer }] },
      { ...host, capabilities: ["navigation.pages.v1"] },
      identity,
      load,
    );
    await unavailable.ready;
    expect(load).not.toHaveBeenCalled();
    unavailable.dispose();
    const missing = initializeNativePluginRuntime(
      { format: 1, plugins: [{ enabled: true, release: consumer }] },
      host,
      identity,
      load,
    );
    await missing.ready;
    expect(load).toHaveBeenCalledOnce();
    expect(missing.registry.getSnapshot()[0]?.status).toBe("unavailable");
    missing.dispose();
  });

  it("keeps the default app independent and does not fetch disabled selections", async () => {
    const load = vi.fn(async () => remote());
    for (const selection of [{ format: 1, plugins: [] }, selected(false)]) {
      const runtime = initializeNativePluginRuntime(selection, host, identity, load);
      await runtime.ready;
      expect(runtime.registry.getSnapshot()).toEqual([]);
      runtime.dispose();
    }
    expect(load).not.toHaveBeenCalled();
  });

  it("refuses an incompatible installed binary before contacting the artifact origin", async () => {
    const load = vi.fn(async () => remote());
    for (const incompatible of [
      { ...host, runtimeVersion: null },
      { ...host, capabilities: [] },
      { ...host, platform: "web" },
    ]) {
      const runtime = initializeNativePluginRuntime(selected(), incompatible, identity, load);
      await runtime.ready;
      expect(runtime.registry.getSnapshot()).toMatchObject([
        { status: "unavailable", declaration: { localId: "notes" } },
      ]);
      runtime.dispose();
    }
    expect(load).not.toHaveBeenCalled();
  });

  it("retains route metadata on network and public singleton failures", async () => {
    for (const load of [
      () => Promise.reject(new Error("offline")),
      async () => ({ nativePlugin: { ...remote().nativePlugin, api: { version: "1" } } }),
    ]) {
      const runtime = initializeNativePluginRuntime(selected(), host, identity, load);
      await runtime.ready;
      expect(runtime.registry.getSnapshot()).toMatchObject([
        { status: "unavailable", declaration: { title: "Notes" } },
      ]);
      runtime.dispose();
    }
  });

  it("revokes the pending load immediately and cannot register a late remote", async () => {
    const artifact = Promise.withResolvers<unknown>();
    const runtime = initializeNativePluginRuntime(
      selected(),
      host,
      identity,
      () => artifact.promise,
    );
    expect(runtime.registry.getSnapshot()[0]?.status).toBe("loading");
    runtime.dispose();
    await runtime.ready;
    artifact.resolve(remote());
    await artifact.promise;
    expect(runtime.registry.getSnapshot()).toMatchObject([{ status: "unavailable" }]);
    expect(runtime.registry.isActive(release.pluginId, release.releaseId)).toBe(false);
  });

  it("activates a compatible public module and releases all actions on teardown", async () => {
    const runtime = initializeNativePluginRuntime(selected(), host, identity, async () => remote());
    await runtime.ready;
    expect(runtime.registry.getSnapshot()[0]?.status).toBe("available");
    runtime.dispose();
    expect(runtime.registry.getSnapshot()[0]?.status).toBe("unavailable");
  });

  it("bounds an unavailable origin without leaving the selection loading", async () => {
    vi.useFakeTimers();
    try {
      const runtime = initializeNativePluginRuntime(
        selected(),
        host,
        identity,
        () => new Promise(() => {}),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await runtime.ready;
      expect(runtime.registry.getSnapshot()[0]?.status).toBe("unavailable");
      runtime.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
