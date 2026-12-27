import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import type { ServerConfig } from "@t3tools/contracts/server";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import * as Schema from "effect/Schema";
import { describe, expect, it, rs } from "@rstest/core";

import { createNativeServerReadSession } from "./serverReadSession";

const identity = { pluginId: "example/native", releaseId: "v1", hostApiVersion: "1" };
const owner = { environmentId: "env-a", projectId: "project-a", threadId: "thread-a" };
const operation = defineFeatureOperation({
  localId: "read",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.String,
  error: Schema.Never,
});

function fixture(scope: "project" | "environment" = "project") {
  const plugin: ServerFeaturePlugin = {
    ...identity,
    generation: "generation-a",
    available: true,
    operations: [{ localId: "read", version: "1", scope, access: "read" }],
  };
  const session = {} as RpcSession;
  const config = {
    environment: {
      environmentId: EnvironmentId.make(owner.environmentId),
    } as ServerConfig["environment"],
    featurePlugins: [plugin],
  };
  let snapshot: ReturnType<Parameters<typeof createNativeServerReadSession>[3]["snapshot"]> = {
    config,
    session,
    canRead: true,
  };
  const listeners = new Set<() => void>();
  const { promise: requested, resolve: recordRequest } = Promise.withResolvers<AbortSignal>();
  const { promise: result, resolve: reply } = Promise.withResolvers<void>();
  type Transport = Parameters<typeof createNativeServerReadSession>[3];
  const invoke = rs.fn((...args: Parameters<Transport["invoke"]>) => recordRequest(args[3].signal));
  const transport: Transport = {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async invoke(...args) {
      invoke(...args);
      await result;
      return { ok: false, code: "internal", retryable: false };
    },
  };
  return {
    transport,
    invoke,
    requested,
    reply: () => reply(),
    change(next: "session" | "generation" | "permission") {
      snapshot =
        next === "session"
          ? { ...snapshot, session: {} as RpcSession }
          : next === "permission"
            ? { ...snapshot, canRead: false }
            : {
                ...snapshot,
                config: { ...config, featurePlugins: [{ ...plugin, generation: "b" }] },
              };
      for (const notify of listeners) notify();
    },
  };
}

describe("native read-only feature bridge", () => {
  it("cannot request a different release, send without read authority, or widen a Settings route", async () => {
    const { transport, change, invoke } = fixture();
    const incompatible = createNativeServerReadSession(
      owner,
      { ...identity, releaseId: "other-release" },
      () => true,
      transport,
    );
    expect(await incompatible.read(operation, {})).toMatchObject({ code: "incompatible" });
    const unscoped = createNativeServerReadSession({}, identity, () => true, transport);
    expect(await unscoped.read(operation, {})).toMatchObject({ code: "invalid-scope" });
    change("permission");
    const forbidden = createNativeServerReadSession(owner, identity, () => true, transport);
    expect(await forbidden.read(operation, {})).toMatchObject({ code: "forbidden" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reads the environment from a Settings route without a project", async () => {
    const { transport, invoke, reply } = fixture("environment");
    const lease = createNativeServerReadSession(
      { environmentId: "env-a" },
      identity,
      () => true,
      transport,
    );
    const read = lease.read({ ...operation, scope: "environment" }, {});
    reply();
    await read;
    expect(invoke.mock.calls.map(([, , , { scope }]) => scope)).toEqual([
      { type: "environment", environmentId: "env-a" },
    ]);
    expect(await lease.read(operation, {})).toMatchObject({ code: "invalid-scope" });
  });

  it.each(["session", "generation", "permission", "route", "caller"] as const)(
    "pins the owning project and discards a late result when %s changes",
    async (kind) => {
      const { transport, change, requested, reply, invoke } = fixture();
      const lease = createNativeServerReadSession(owner, identity, () => true, transport);
      const caller = new AbortController();
      const read = lease.read(operation, {}, { signal: caller.signal });
      const signal = await requested;
      expect(invoke).toHaveBeenCalledWith(
        identity,
        operation,
        {},
        {
          scope: { type: "project", environmentId: "env-a", projectId: "project-a" },
          session: expect.any(Object),
          generation: "generation-a",
          signal,
        },
      );
      if (kind === "route") lease.dispose();
      else if (kind === "caller") caller.abort();
      else change(kind);
      expect(signal.aborted).toBe(true);
      reply();
      expect(await read).toMatchObject({ code: "cancelled" });
      expect(invoke).toHaveBeenCalledOnce();
    },
  );
});
