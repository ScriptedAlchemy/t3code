import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import {
  featureBridgeContext,
  featureBridgeHandlers,
  type FeatureBridgeRunners,
} from "@t3tools/client-runtime/pluginRuntime/featureBridge";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import type { NavigationPageMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { defineFeatureCommand } from "@t3tools/plugin-api/feature-domain";
import { defineFeatureSubscription } from "@t3tools/plugin-api/feature-subscription";
import { describe, expect, it } from "@rstest/core";
import * as Schema from "effect/Schema";

import { createBridgedFeatureClient } from "./bridgedFeatureClient";

const identity = { pluginId: "t3/notes", releaseId: "r1", hostApiVersion: "1" };
const thread = { environmentId: "env", projectId: "p", threadId: "t" };
const context = (canOperate = true) =>
  featureBridgeContext({
    owner: thread,
    config: {
      environment: { environmentId: "env" },
      featurePlugins: [
        {
          ...identity,
          available: true,
          generation: "g1",
          operations: [],
          domains: [
            { localId: "notes", stateVersion: 1, commands: [{ localId: "add", version: "1" }] },
          ],
          subscriptions: [{ localId: "feed", version: "1", domainId: "notes" }],
          projectStorageWatch: ["drafts"],
        },
      ] as never,
    } as never,
    admitted: [{ pluginId: identity.pluginId, releaseId: identity.releaseId }],
    canRead: true,
    canReadFiles: false,
    canOperate,
  })!;

/** The plugin's own schemas: the page encodes and decodes with them, the host never sees them. */
const Count = Schema.NumberFromString;
const add = defineFeatureCommand({
  localId: "add",
  version: "1",
  input: Schema.Struct({ by: Count }),
  output: Count,
  error: Schema.Struct({ reason: Schema.String }),
});
const feed = defineFeatureSubscription({
  localId: "feed",
  version: "1",
  domainId: "notes",
  state: Schema.Struct({ total: Count }),
});

/** A runtime page's feature client wired to a real host, with the server's answers scripted. */
function page(runners: FeatureBridgeRunners, canOperate = true) {
  const ctx = context(canOperate);
  const mount: NavigationPageMount = {
    surface: "navigation.page",
    contributionId: "t3/notes/board",
    scope: thread,
    feature: ctx,
  };
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () =>
      featureBridgeHandlers({
        context: () => ctx,
        invoke: async () => ({ ok: false, code: "unavailable", retryable: false }),
        runners,
      }),
    send: (message) => client.receive(JSON.stringify(message)),
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.post({ _tag: "ready" });
  return createBridgedFeatureClient(client, ctx);
}

const idle: FeatureBridgeRunners = {
  command: async () => {
    throw new Error("unused");
  },
  watch: async () => ({ ok: true, value: undefined }),
  watchProjectCollection: async () => ({ ok: true, value: undefined }),
};

describe("runtime page feature client", () => {
  it("sends a command's encoded input and decodes its answer with the plugin's schemas", async () => {
    const sent: unknown[] = [];
    const client = page({
      ...idle,
      command: async (params, generation) => {
        sent.push([params.input, params.command, generation]);
        return { ok: true, commandId: params.commandId, value: "5", revision: 2, replayed: false };
      },
    });
    expect(client.commandAvailability(identity, "notes", add, thread)).toEqual({ available: true });
    expect(
      await client.command(identity, "notes", add, { by: 2 }, { scope: thread, commandId: "c-1" }),
    ).toEqual({ ok: true, commandId: "c-1", value: 5, revision: 2, replayed: false });
    expect(sent).toEqual([[{ by: "2" }, { localId: "add", version: "1" }, "g1"]]);
  });

  it("decodes a plugin error and reports bridge refusals as the command's own", async () => {
    const client = page({
      ...idle,
      command: async (params) => ({
        ok: false,
        commandId: params.commandId,
        code: "plugin-error",
        retryable: false,
        uncertain: false,
        pluginError: { reason: "full" },
      }),
    });
    expect(
      await client.command(identity, "notes", add, { by: 1 }, { scope: thread, commandId: "c-2" }),
    ).toMatchObject({ ok: false, code: "plugin-error", pluginError: { reason: "full" } });
    const withheld = page(idle, false);
    expect(withheld.commandAvailability(identity, "notes", add, thread)).toEqual({
      available: false,
      code: "forbidden",
    });
    expect(
      await withheld.command(
        identity,
        "notes",
        add,
        { by: 1 },
        { scope: thread, commandId: "c-3" },
      ),
    ).toEqual({
      ok: false,
      commandId: "c-3",
      code: "forbidden",
      retryable: false,
      uncertain: false,
    });
  });

  it("applies each subscription frame with decoded state before the next arrives", async () => {
    const client = page({
      ...idle,
      watch: async (_params, _signal, onUpdate) => {
        for (const total of ["1", "2"])
          await onUpdate({
            type: total === "1" ? "snapshot" : "update",
            requestId: "q",
            cursor: total,
            snapshot: {
              pluginId: identity.pluginId,
              domainId: "notes",
              scope: thread,
              stateVersion: 1,
              revision: Number(total),
              state: { total },
            },
            events: [],
          });
        await onUpdate({ type: "resync", requestId: "q" });
        return { ok: true, value: undefined };
      },
    });
    const seen: unknown[] = [];
    expect(client.subscriptionAvailability(identity, feed, thread)).toEqual({ available: true });
    expect(
      await client.watch(identity, feed, {
        scope: thread,
        onUpdate: async (update) => {
          await Promise.resolve();
          seen.push(update.type === "resync" ? "resync" : update.snapshot.state.total);
        },
      }),
    ).toEqual({ ok: true, value: undefined });
    expect(seen).toEqual([1, 2, "resync"]);
  });

  it("watches a project collection and ends with the host's reason", async () => {
    const client = page({
      ...idle,
      watchProjectCollection: async (_params, _signal, onUpdate) => {
        await onUpdate({ type: "snapshot", requestId: "q", cursor: "c", revision: 0 });
        return { ok: false, code: "incompatible", retryable: false };
      },
    });
    const project = { type: "project", environmentId: "env", projectId: "p" } as const;
    const frames: unknown[] = [];
    expect(client.projectCollectionAvailability(identity, "drafts", project)).toEqual({
      available: true,
    });
    expect(
      await client.watchProjectCollection(identity, "drafts", {
        scope: project,
        onUpdate: (update) =>
          void frames.push(update.type === "resync" ? "resync" : update.revision),
      }),
    ).toEqual({ ok: false, code: "incompatible", retryable: false });
    expect(frames).toEqual([0]);
    expect(
      client.projectCollectionAvailability(identity, "drafts", {
        type: "project",
        environmentId: "env",
        projectId: "other",
      }),
    ).toEqual({ available: false, code: "invalid-scope" });
  });

  it("ends a watch whose frame the plugin fails to apply", async () => {
    let hostSignal: AbortSignal | null = null;
    const client = page({
      ...idle,
      watchProjectCollection: (_params, signal, onUpdate) => {
        hostSignal = signal;
        void onUpdate({ type: "snapshot", requestId: "q", cursor: "c", revision: 0 });
        return new Promise((resolve) =>
          signal.addEventListener("abort", () =>
            resolve({ ok: false, code: "cancelled", retryable: false }),
          ),
        );
      },
    });
    expect(
      await client.watchProjectCollection(identity, "drafts", {
        scope: thread,
        onUpdate: () => {
          throw new Error("plugin bug");
        },
      }),
    ).toEqual({ ok: false, code: "internal", retryable: false });
    expect(hostSignal!.aborted).toBe(true);
  });
});
