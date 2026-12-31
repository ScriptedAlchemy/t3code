import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import type { ServerConfig } from "@t3tools/contracts/server";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import type { FeatureResult } from "@t3tools/plugin-api/feature-client";
import { defineNativePlugin } from "@t3tools/plugin-api/native";
import { createNativePluginRegistry } from "@t3tools/plugin-api/native-registry";
import {
  NATIVE_SERVER_READ_CAPABILITY,
  type NativePageTarget,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@rstest/core";

import { createNativePageSession } from "./pageController";
import { createNativeServerReadSession } from "./serverReadSession";

// Lifecycle regressions for an embedded native plugin page: the page controller wired to the
// real read session, with a transport whose replies the test releases one at a time.

const release: NativePluginRelease = {
  format: 1,
  pluginId: "example/native",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.88.1",
  effectVersion: "4.1.6",
  runtimeVersion: "binary-v1",
  platforms: ["ios", "android"],
  requiredCapabilities: [NATIVE_SERVER_READ_CAPABILITY],
  pages: [{ localId: "notes", title: "Notes", presentation: "page", locations: ["settings"] }],
  artifact: {
    entry: "https://plugins.example/native/mf-manifest.json",
    expose: "./native",
    container: "native_notes",
  },
};
const target: NativePageTarget = {
  pluginId: release.pluginId,
  pageId: "notes",
  environmentId: "env-a",
  projectId: "project-a",
  threadId: "thread-a",
};
const operation = defineFeatureOperation({
  localId: "read",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.String,
  error: Schema.Never,
});

type Transport = Parameters<typeof createNativeServerReadSession>[3];
type Snapshot = ReturnType<Transport["snapshot"]>;
type Reply = FeatureResult<unknown, unknown>;

function host() {
  const plugin: ServerFeaturePlugin = {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    generation: "generation-a",
    available: true,
    operations: [{ localId: "read", version: "1", scope: "thread", access: "read" }],
  };
  const config = (generation: string) => ({
    environment: {
      environmentId: EnvironmentId.make("env-a"),
    } as ServerConfig["environment"],
    featurePlugins: [{ ...plugin, generation }],
  });
  const first = { label: "first" } as unknown as RpcSession;
  let snapshot: Snapshot = { config: config("generation-a"), session: first, canRead: true };
  const listeners = new Set<() => void>();
  const calls: Array<{
    readonly session: RpcSession;
    readonly generation: string;
    readonly signal: AbortSignal;
    readonly reply: (value: Reply) => void;
  }> = [];
  const transport: Transport = {
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    invoke(_identity, _operation, _input, binding) {
      const { promise, resolve } = Promise.withResolvers<Reply>();
      calls.push({
        session: binding.session,
        generation: binding.generation,
        signal: binding.signal,
        reply: resolve,
      });
      return promise as never;
    },
  };
  const set = (next: Partial<Snapshot> & { generation?: string }) => {
    const { generation, ...rest } = next;
    snapshot = {
      ...snapshot,
      ...rest,
      ...(generation ? { config: config(generation) } : {}),
    };
    for (const notify of listeners) notify();
  };

  const identity = { react: {}, reactNative: {}, effect: {} };
  const registry = createNativePluginRegistry(
    { format: 1, plugins: [{ enabled: true, release }] },
    identity,
  );
  registry.register(release, {
    nativePlugin: defineNativePlugin(
      release,
      [{ localId: "notes", Component: () => null }],
      identity,
    ),
  });
  const entry = registry.getSnapshot()[0]!;
  const closers = new Set<(wasPrevented?: () => boolean) => void>();
  const leases: Array<{ dispose: () => void }> = [];
  let current = true;
  const mount = () =>
    createNativePageSession({
      entry,
      target,
      registry,
      bindServerRead(scope, owner, isCurrent) {
        const lease = createNativeServerReadSession(scope, owner, isCurrent, transport);
        leases.push(lease);
        return lease;
      },
      services: {
        container: () => undefined,
        subscribeClose(listener) {
          closers.add(listener);
          return () => {
            closers.delete(listener);
          };
        },
      },
      isCurrent: () => current,
      open: () => true,
      back: () => {},
    });
  return {
    mount,
    calls,
    listeners,
    closers,
    registry,
    first,
    set,
    select: (value: boolean) => {
      current = value;
    },
  };
}

const ok = (value: string): Reply => ({ ok: true, value });

describe("embedded native plugin lifecycle", () => {
  it("cancels an unmounted page's read and keeps its late reply out of the remounted page", async () => {
    const t = host();
    const before = t.mount();
    const stale = before.controller.readServer(operation, {});
    expect(t.calls).toHaveLength(1);
    before.dispose();
    expect(t.calls[0]!.signal.aborted).toBe(true);
    expect(t.closers.size).toBe(0);

    const after = t.mount();
    const fresh = after.controller.readServer(operation, {});
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]!.signal.aborted).toBe(false);
    t.calls[0]!.reply(ok("from the unmounted page"));
    t.calls[1]!.reply(ok("from the remounted page"));
    expect(await stale).toEqual({ ok: false, code: "cancelled", retryable: false });
    expect(await fresh).toEqual(ok("from the remounted page"));

    // A retained controller from the first mount stays dead after the remount.
    expect(await before.controller.readServer(operation, {})).toMatchObject({ code: "cancelled" });
    expect(t.calls).toHaveLength(2);
    after.dispose();
    expect(t.listeners.size).toBe(0);
    t.registry.dispose();
  });

  it("disposes the bridge when the route closes and restores it when a listener keeps the route", async () => {
    const t = host();
    const page = t.mount();
    const inflight = page.controller.readServer(operation, {});
    let prevented = true;
    for (const close of t.closers) close(() => prevented);
    // Dispatch stops at once, before the navigator decides.
    expect(await page.controller.readServer(operation, {})).toMatchObject({ code: "cancelled" });
    await Promise.resolve();
    expect(t.calls[0]!.signal.aborted).toBe(false);
    const kept = page.controller.readServer(operation, {});
    t.calls[0]!.reply(ok("kept"));
    t.calls[1]!.reply(ok("kept again"));
    expect(await inflight).toEqual(ok("kept"));
    expect(await kept).toEqual(ok("kept again"));

    const last = page.controller.readServer(operation, {});
    prevented = false;
    for (const close of t.closers) close(() => prevented);
    await Promise.resolve();
    expect(t.calls[2]!.signal.aborted).toBe(true);
    t.calls[2]!.reply(ok("after close"));
    expect(await last).toMatchObject({ code: "cancelled" });
    page.dispose();
    t.registry.dispose();
  });

  it("cancels on disconnect, reports a retryable gap, and reads on the new session after reconnect", async () => {
    const t = host();
    const page = t.mount();
    const dropped = page.controller.readServer(operation, {});
    t.set({ session: null });
    expect(t.calls[0]!.signal.aborted).toBe(true);
    t.calls[0]!.reply(ok("over the dropped session"));
    expect(await dropped).toMatchObject({ code: "cancelled" });

    expect(await page.controller.readServer(operation, {})).toEqual({
      ok: false,
      code: "unavailable",
      retryable: true,
    });
    expect(t.calls).toHaveLength(1);

    const second = { label: "second" } as unknown as RpcSession;
    t.set({ session: second, generation: "generation-b" });
    const resumed = page.controller.readServer(operation, {});
    expect(t.calls[1]).toMatchObject({ session: second, generation: "generation-b" });
    t.calls[1]!.reply(ok("after reconnect"));
    expect(await resumed).toEqual(ok("after reconnect"));
    page.dispose();
    t.registry.dispose();
  });

  it.each([
    [
      "session",
      (t: ReturnType<typeof host>) => {
        t.set({ session: { label: "between" } as unknown as RpcSession });
        t.set({ session: t.first });
      },
    ],
    [
      "generation",
      (t: ReturnType<typeof host>) => {
        t.set({ generation: "generation-b" });
        t.set({ generation: "generation-a" });
      },
    ],
    [
      "permission",
      (t: ReturnType<typeof host>) => {
        t.set({ canRead: false });
        t.set({ canRead: true });
      },
    ],
    [
      "selection",
      (t: ReturnType<typeof host>) => {
        t.select(false);
        t.set({});
        t.select(true);
        t.set({});
      },
    ],
  ] as const)(
    "drops a stale reply when the %s changes and changes back before it arrives",
    async (_kind, flip) => {
      const t = host();
      const page = t.mount();
      const read = page.controller.readServer(operation, {});
      flip(t);
      expect(t.calls[0]!.signal.aborted).toBe(true);
      t.calls[0]!.reply(ok("stale"));
      expect(await read).toMatchObject({ code: "cancelled" });

      const retry = page.controller.readServer(operation, {});
      t.calls[1]!.reply(ok("fresh"));
      expect(await retry).toEqual(ok("fresh"));
      page.dispose();
      t.registry.dispose();
    },
  );

  it("cancels only the read whose caller aborted and leaves no subscriptions behind", async () => {
    const t = host();
    const page = t.mount();
    const early = new AbortController();
    early.abort();
    expect(await page.controller.readServer(operation, {}, { signal: early.signal })).toMatchObject(
      { code: "cancelled" },
    );
    expect(t.calls).toHaveLength(0);

    const caller = new AbortController();
    const abandoned = page.controller.readServer(operation, {}, { signal: caller.signal });
    const kept = page.controller.readServer(operation, {});
    expect(t.listeners.size).toBe(2);
    caller.abort();
    expect(t.calls[0]!.signal.aborted).toBe(true);
    expect(t.calls[1]!.signal.aborted).toBe(false);
    t.calls[1]!.reply(ok("kept"));
    t.calls[0]!.reply(ok("abandoned"));
    expect(await abandoned).toMatchObject({ code: "cancelled" });
    expect(await kept).toEqual(ok("kept"));
    expect(t.listeners.size).toBe(0);
    page.dispose();
    t.registry.dispose();
  });

  it("cancels in-flight reads when the release is withdrawn while the page stays mounted", async () => {
    const t = host();
    const page = t.mount();
    const read = page.controller.readServer(operation, {});
    t.registry.markUnavailable(release.pluginId);
    expect(t.calls[0]!.signal.aborted).toBe(true);
    t.calls[0]!.reply(ok("from the withdrawn release"));
    expect(await read).toMatchObject({ code: "cancelled" });
    expect(await page.controller.readServer(operation, {})).toMatchObject({ code: "cancelled" });
    expect(t.calls).toHaveLength(1);
    page.dispose();
    t.registry.dispose();
  });
});
