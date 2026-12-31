import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
import { mayCallFeature } from "./featureBridgeRules.ts";
import {
  answerFeatureCommand,
  answerFeatureWatch,
  answerProjectCollectionWatch,
  featureBridgeContext,
  featureBridgeHandlers,
  type FeatureBridgeContext,
  type FeatureBridgeRunners,
  type FeatureCollectionWatchParams,
  type FeatureCommandParams,
  type FeatureWatchParams,
} from "./featureBridge.ts";
import { createPluginRuntimeHost, type PluginRuntimeHandlers } from "./host.ts";
import { PLUGIN_RUNTIME_READY_DEADLINE_MS } from "./pageHandshake.ts";
import type { NavigationPageMount, PluginRuntimeMount } from "./protocol.ts";

const identity = { pluginId: "t3/notes", releaseId: "r1", hostApiVersion: "1" };
const plugin = (generation: string, releaseId = "r1") => ({
  ...identity,
  releaseId,
  available: true,
  generation,
  operations: [],
  domains: [{ localId: "notes", stateVersion: 1, commands: [{ localId: "add", version: "1" }] }],
  subscriptions: [{ localId: "feed", version: "1", domainId: "notes" }],
  projectStorageWatch: ["drafts"],
});
const config = (plugins: ReadonlyArray<ReturnType<typeof plugin>>) =>
  ({ environment: { environmentId: "env" }, featurePlugins: plugins }) as never;
const owner = { environmentId: "env", projectId: "p", threadId: "t" };
const context = (
  overrides: { canRead?: boolean; canOperate?: boolean; generation?: string | null } = {},
): FeatureBridgeContext | null =>
  featureBridgeContext({
    owner,
    config: config(overrides.generation === null ? [] : [plugin(overrides.generation ?? "g1")]),
    admitted: [{ pluginId: identity.pluginId, releaseId: "r1" }],
    canRead: overrides.canRead ?? true,
    canReadFiles: false,
    canOperate: overrides.canOperate ?? true,
  }) ?? null;

const thread = { environmentId: "env", projectId: "p", threadId: "t" };
const commandParams = (overrides: Partial<FeatureCommandParams> = {}): FeatureCommandParams =>
  ({
    identity,
    domainId: "notes",
    command: { localId: "add", version: "1" },
    input: { text: "hi" },
    scope: thread,
    commandId: "c-1",
    ...overrides,
  }) as FeatureCommandParams;
const watchParams = (overrides: Partial<FeatureWatchParams> = {}): FeatureWatchParams =>
  ({
    identity,
    subscription: { localId: "feed", version: "1", domainId: "notes" },
    scope: thread,
    ...overrides,
  }) as FeatureWatchParams;
const collectionParams = (scope: unknown): FeatureCollectionWatchParams =>
  ({ identity, collectionId: "drafts", scope }) as FeatureCollectionWatchParams;

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** A server watch the test drives: each `emit` waits for the host to apply it. */
function serverWatch() {
  let onUpdate: ((update: unknown) => Promise<void>) | null = null;
  let end: (() => void) | null = null;
  let signal: AbortSignal | null = null;
  const run = (watchSignal: AbortSignal, apply: (update: unknown) => Promise<void>) =>
    new Promise<{ ok: true; value: void }>((resolve) => {
      onUpdate = apply;
      signal = watchSignal;
      end = () => resolve({ ok: true, value: undefined });
      watchSignal.addEventListener("abort", () => resolve({ ok: true, value: undefined }));
    });
  return {
    run,
    emit: (update: unknown) => onUpdate!(update),
    end: () => end!(),
    signal: () => signal!,
  };
}

describe("bridged plugin commands", () => {
  it("runs a command in the owner's scope with the release generation", async () => {
    const calls: unknown[] = [];
    const result = await answerFeatureCommand(
      context(),
      commandParams(),
      new AbortController().signal,
      async (params, generation) => {
        calls.push([params.commandId, generation]);
        return { ok: true, commandId: params.commandId, value: 1, revision: 3, replayed: false };
      },
    );
    expect(result).toMatchObject({ ok: true, revision: 3 });
    expect(calls).toEqual([["c-1", "g1"]]);
  });

  it("refuses without the operate grant or outside the owner's scope, before sending", async () => {
    const execute = async () => {
      throw new Error("must not run");
    };
    const signal = new AbortController().signal;
    expect(
      await answerFeatureCommand(context({ canOperate: false }), commandParams(), signal, execute),
    ).toEqual({
      ok: false,
      commandId: "c-1",
      code: "forbidden",
      retryable: false,
      uncertain: false,
    });
    expect(
      await answerFeatureCommand(
        context(),
        commandParams({ scope: { ...thread, threadId: "other" } as never }),
        signal,
        execute,
      ),
    ).toMatchObject({ code: "invalid-scope" });
    // A thread command named with a project scope is a different command.
    expect(
      await answerFeatureCommand(
        context(),
        commandParams({
          scope: { type: "project", environmentId: "env", projectId: "p" } as never,
        }),
        signal,
        execute,
      ),
    ).toMatchObject({ code: "invalid-scope" });
    expect(await answerFeatureCommand(null, commandParams(), signal, execute)).toMatchObject({
      code: "cancelled",
    });
  });

  it("sends a withdrawn release's command with no generation, so only a saved receipt answers", async () => {
    const generations: unknown[] = [];
    await answerFeatureCommand(
      context({ generation: null }),
      commandParams(),
      new AbortController().signal,
      async (params, generation) => {
        generations.push(generation);
        return {
          ok: false,
          commandId: params.commandId,
          code: "unavailable",
          retryable: true,
          uncertain: false,
        };
      },
    );
    expect(generations).toEqual([null]);
  });

  it("never offers commands to a page whose host withholds the operate grant", () => {
    expect(context({ canOperate: false })?.canOperate).toBe(false);
    expect(
      featureBridgeContext({
        owner,
        config: config([plugin("g1")]),
        admitted: [{ pluginId: identity.pluginId, releaseId: "r1" }],
        canRead: true,
        canReadFiles: false,
      })?.canOperate,
    ).toBe(false);
  });
});

describe("bridged live subscriptions", () => {
  it("forwards frames while the release and grant stand, and ends when the server does", async () => {
    const server = serverWatch();
    const fed: unknown[] = [];
    const result = answerFeatureWatch({
      context: () => context(),
      params: watchParams(),
      signal: new AbortController().signal,
      feed: async (update) => void fed.push(update),
      watch: (_params, signal, onUpdate) => server.run(signal, onUpdate),
    });
    await settle();
    await server.emit("snapshot");
    await server.emit("update");
    server.end();
    expect(await result).toEqual({ ok: true, value: undefined });
    expect(fed).toEqual(["snapshot", "update"]);
  });

  it("ends a watch whose release was replaced before its next frame reaches the page", async () => {
    let generation = "g1";
    const server = serverWatch();
    const fed: unknown[] = [];
    const result = answerFeatureWatch({
      context: () => context({ generation }),
      params: watchParams(),
      signal: new AbortController().signal,
      feed: async (update) => void fed.push(update),
      watch: (_params, signal, onUpdate) => server.run(signal, onUpdate),
    });
    await settle();
    await server.emit("from g1");
    generation = "g2";
    await server.emit("from g2");
    expect(await result).toEqual({ ok: false, code: "incompatible", retryable: false });
    expect(fed).toEqual(["from g1"]);
    expect(server.signal().aborted).toBe(true);
  });

  it("ends a quiet watch as soon as the host loses the grant or withdraws the release", async () => {
    for (const [change, code] of [
      [{ canRead: false }, "forbidden"],
      [{ generation: null }, "unavailable"],
    ] as const) {
      let current: Parameters<typeof context>[0] = {};
      const listeners = new Set<() => void>();
      const server = serverWatch();
      const result = answerFeatureWatch({
        context: () => context(current),
        changes: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        params: watchParams(),
        signal: new AbortController().signal,
        feed: async () => {},
        watch: (_params, signal, onUpdate) => server.run(signal, onUpdate),
      });
      await settle();
      current = change;
      for (const listener of listeners) listener();
      expect(await result).toEqual({ ok: false, code, retryable: code === "unavailable" });
      expect(server.signal().aborted).toBe(true);
      expect(listeners.size).toBe(0);
    }
  });

  it("refuses another thread, or a reader without the grant, without opening a watch", async () => {
    const opened: unknown[] = [];
    const watch: FeatureBridgeRunners["watch"] = async (params) => {
      opened.push(params);
      return { ok: true, value: undefined };
    };
    const run = (ctx: FeatureBridgeContext | null, params: FeatureWatchParams) =>
      answerFeatureWatch({
        context: () => ctx,
        params,
        signal: new AbortController().signal,
        feed: async () => {},
        watch,
      });
    expect(
      await run(context(), watchParams({ scope: { ...thread, threadId: "u" } as never })),
    ).toMatchObject({
      code: "invalid-scope",
    });
    expect(await run(context({ canRead: false }), watchParams())).toMatchObject({
      code: "forbidden",
    });
    expect(await run(null, watchParams())).toMatchObject({ code: "cancelled" });
    expect(opened).toEqual([]);
  });
});

describe("bridged project collections", () => {
  it("watches only the owner's project or thread, never the environment or another project", async () => {
    const opened: unknown[] = [];
    const run = (scope: unknown) =>
      answerProjectCollectionWatch({
        context: () => context(),
        params: collectionParams(scope),
        signal: new AbortController().signal,
        feed: async () => {},
        watch: async (params) => {
          opened.push(params.scope);
          return { ok: true, value: undefined };
        },
      });
    const project = { type: "project", environmentId: "env", projectId: "p" };
    expect(await run(project)).toEqual({ ok: true, value: undefined });
    expect(await run(thread)).toEqual({ ok: true, value: undefined });
    expect(await run({ type: "environment", environmentId: "env" })).toMatchObject({
      code: "invalid-scope",
    });
    expect(await run({ ...project, projectId: "q" })).toMatchObject({ code: "invalid-scope" });
    expect(opened).toEqual([project, thread]);
  });
});

const pageMount = (feature: FeatureBridgeContext | undefined): NavigationPageMount => ({
  surface: "navigation.page",
  contributionId: "t3/notes/board",
  scope: { environmentId: "env", projectId: "p", threadId: "t" },
  ...(feature === undefined ? {} : { feature }),
});

/** A runtime page wired to a host, through the same messages a WebView carries. */
function connect(mount: PluginRuntimeMount, handlers: PluginRuntimeHandlers) {
  const sent: unknown[] = [];
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => handlers,
    send: (message) => {
      sent.push(message);
      client.receive(JSON.stringify(message));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.post({ _tag: "ready" });
  return { host, client, sent };
}

describe("runtime bridge capabilities", () => {
  const runners = (calls: unknown[]): FeatureBridgeRunners => ({
    command: async (params, generation) => {
      calls.push(["command", params.identity.pluginId, generation]);
      return { ok: true, commandId: params.commandId, value: null, revision: 1, replayed: false };
    },
    watch: async () => ({ ok: true, value: undefined }),
    watchProjectCollection: async () => ({ ok: true, value: undefined }),
  });

  it("lets a page command only its own plugin, and only when mounted with the operate grant", async () => {
    const calls: unknown[] = [];
    const handlers = featureBridgeHandlers({
      context: () => context(),
      invoke: async () => ({ ok: true, value: null }),
      runners: runners(calls),
    });
    const granted = connect(pageMount(context() ?? undefined), handlers);
    expect(await granted.client.request("feature.command", commandParams())).toMatchObject({
      ok: true,
    });
    expect(
      await granted.client.request(
        "feature.command",
        commandParams({ identity: { ...identity, pluginId: "t3/notes/x" } }),
      ),
    ).toEqual({ ok: false, code: "forbidden" });
    const withheld = connect(pageMount(context({ canOperate: false }) ?? undefined), handlers);
    expect(await withheld.client.request("feature.command", commandParams())).toEqual({
      ok: false,
      code: "forbidden",
    });
    const unscoped = connect(pageMount(undefined), handlers);
    expect(
      await unscoped.client.request("feature.watch", watchParams(), undefined, () => {}),
    ).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(calls).toEqual([["command", "t3/notes", "g1"]]);
  });

  it("sends each frame only after the page applied the one before", async () => {
    let release: () => void = () => {};
    const order: string[] = [];
    const feeds: Array<Promise<void>> = [];
    const handlers: PluginRuntimeHandlers = {
      "feature.watch": async (_params, _signal, feed) => {
        feeds.push(feed("one"));
        order.push("sent one");
        await feeds[0];
        order.push("acked one");
        await feed("two");
        order.push("acked two");
        return { ok: true, value: undefined };
      },
    };
    const { client, sent } = connect(pageMount(context() ?? undefined), handlers);
    const applied: unknown[] = [];
    const result = client.request("feature.watch", watchParams(), undefined, (update) => {
      applied.push(update);
      if (update === "one") return new Promise<void>((resolve) => (release = resolve));
    });
    await settle();
    expect(order).toEqual(["sent one"]);
    expect(sent.filter((m) => (m as { _tag: string })._tag === "feed")).toHaveLength(1);
    release();
    expect(await result).toEqual({ ok: true, value: undefined });
    expect(order).toEqual(["sent one", "acked one", "acked two"]);
    expect(applied).toEqual(["one", "two"]);
  });

  it("stops a page's watches when it reloads or leaves, and sends it nothing more", async () => {
    for (const leave of ["detach", "dispose", "cancel"] as const) {
      let watchSignal: AbortSignal | null = null;
      let pending: Promise<void> | null = null;
      const handlers: PluginRuntimeHandlers = {
        "feature.watch": (_params, signal, feed) => {
          watchSignal = signal;
          pending = feed("first");
          return new Promise((resolve) =>
            signal.addEventListener("abort", () => resolve({ ok: false, code: "cancelled" })),
          );
        },
      };
      const { host, client, sent } = connect(pageMount(context() ?? undefined), handlers);
      const aborted = new AbortController();
      void client.request(
        "feature.watch",
        watchParams(),
        aborted.signal,
        () => new Promise(() => {}),
      );
      await settle();
      const before = sent.length;
      if (leave === "detach") host.detach();
      else if (leave === "dispose") host.dispose();
      else aborted.abort();
      await settle();
      expect(watchSignal!.aborted).toBe(true);
      // The frame the page never applied no longer holds the watch open.
      await pending;
      expect(sent.slice(before).filter((m) => (m as { _tag: string })._tag === "feed")).toEqual([]);
    }
  });

  it("never lets an earlier load's late watch settlement release a newer page's frame under the same id", async () => {
    for (const order of ["before the new ready", "after the new frame"] as const) {
      // Each watch ignores its abort and ends only when the test finishes it.
      const watches: Array<{
        readonly feed: (update: unknown) => Promise<void>;
        readonly finish: () => void;
      }> = [];
      const handlers: PluginRuntimeHandlers = {
        "feature.watch": (_params, _signal, feed) =>
          new Promise((resolve) =>
            watches.push({ feed, finish: () => resolve({ ok: true, value: undefined }) }),
          ),
      };
      const sent: Array<{ readonly _tag: string }> = [];
      let page!: ReturnType<typeof createPluginRuntimeClient>;
      const host = createPluginRuntimeHost({
        mount: pageMount(context() ?? undefined),
        theme: "light",
        locale: "en",
        handlers: () => handlers,
        send: (message) => {
          sent.push(message);
          page.receive(JSON.stringify(message));
        },
        onState: () => {},
      });
      const load = () => {
        page = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
        page.post({ _tag: "ready" });
        return page;
      };
      // The page never applies a frame, so each stays held until its request ends.
      const hold = () => new Promise<void>(() => {});
      void load().request("feature.watch", watchParams(), undefined, hold);
      await settle();
      host.detach();
      if (order === "before the new ready") {
        watches[0]!.finish();
        await settle();
      }
      void load().request("feature.watch", watchParams(), undefined, hold);
      await settle();
      let released = false;
      void watches[1]!.feed("newer").then(() => (released = true));
      await settle();
      if (order === "after the new frame") {
        watches[0]!.finish();
        await settle();
      }
      expect(released, order).toBe(false);
      expect(
        sent.filter(({ _tag }) => _tag === "response"),
        order,
      ).toEqual([]);
      host.dispose();
    }
  });

  it("refuses a frame too large for the page instead of stalling the watch", async () => {
    let refused: unknown = null;
    const handlers: PluginRuntimeHandlers = {
      "feature.watch": async (_params, _signal, feed) => {
        await feed("x".repeat(2_000_000)).catch((error: unknown) => (refused = error));
        return { ok: false, code: "internal", retryable: false };
      },
    };
    const { client, sent } = connect(pageMount(context() ?? undefined), handlers);
    expect(await client.request("feature.watch", watchParams(), undefined, () => {})).toMatchObject(
      {
        code: "internal",
      },
    );
    expect(refused).toBeInstanceOf(RangeError);
    expect(sent.some((m) => (m as { _tag: string })._tag === "feed")).toBe(false);
  });
});

/** Two plugins the host admits in one scope: `t3/notes` and `t3/other`. */
const shared = (canOperate = true) =>
  featureBridgeContext({
    owner,
    config: config([plugin("g1"), { ...plugin("g9", "r9"), pluginId: "t3/other" }]),
    admitted: [
      { pluginId: "t3/notes", releaseId: "r1" },
      { pluginId: "t3/other", releaseId: "r9" },
    ],
    canRead: true,
    canReadFiles: false,
    canOperate,
  })!;
const other = { pluginId: "t3/other", releaseId: "r9", hostApiVersion: "1" };

describe("which release a page may command as", () => {
  const sent = (calls: unknown[]): FeatureBridgeRunners => ({
    command: async (params) => {
      calls.push(`${params.identity.pluginId}@${params.identity.releaseId}`);
      return { ok: true, commandId: params.commandId, value: null, revision: 1, replayed: false };
    },
    watch: async () => ({ ok: true, value: undefined }),
    watchProjectCollection: async () => ({ ok: true, value: undefined }),
  });
  const bridge = (mount: PluginRuntimeMount, calls: unknown[]) =>
    connect(
      mount,
      featureBridgeHandlers({
        context: () => shared(),
        invoke: async () => ({ ok: true, value: null }),
        runners: sent(calls),
      }),
    ).client;
  const forbidden = { ok: false, code: "forbidden" };

  it("never lets a strip of several plugins' views command, even as an admitted release", async () => {
    const calls: unknown[] = [];
    const client = bridge(
      {
        surface: "view",
        view: "thread.linked-items",
        scope: thread,
        data: { items: [] },
        admitted: [
          { pluginId: "t3/notes", releaseId: "r1" },
          { pluginId: "t3/other", releaseId: "r9" },
        ],
        feature: shared(),
      } as PluginRuntimeMount,
      calls,
    );
    for (const caller of [identity, other])
      expect(await client.request("feature.command", commandParams({ identity: caller }))).toEqual(
        forbidden,
      );
    // Reads stay as they were: the strip reads its admitted releases.
    expect(
      await client.request("feature.watch", watchParams({ identity: other }), undefined, () => {}),
    ).toEqual({ ok: true, value: undefined });
    expect(calls).toEqual([]);
  });

  it("lets a file's view command only as the exact release the user opened it from", async () => {
    const calls: unknown[] = [];
    const client = bridge(
      {
        surface: "view",
        view: "file.preview.actions",
        scope: thread,
        data: { path: "a.ts", text: "", initialLine: null, workspaceRevision: null },
        selection: { contributionId: "t3/notes/lint", pluginId: "t3/notes", releaseId: "r1" },
        feature: shared(),
      } as PluginRuntimeMount,
      calls,
    );
    expect(await client.request("feature.command", commandParams())).toMatchObject({ ok: true });
    expect(await client.request("feature.command", commandParams({ identity: other }))).toEqual(
      forbidden,
    );
    expect(
      await client.request(
        "feature.command",
        commandParams({ identity: { ...identity, releaseId: "r0" } }),
      ),
    ).toEqual(forbidden);
    expect(calls).toEqual(["t3/notes@r1"]);
  });

  it("lets a page command only as its own plugin's admitted release", async () => {
    const calls: unknown[] = [];
    const page = bridge(pageMount(shared()), calls);
    expect(await page.request("feature.command", commandParams())).toMatchObject({ ok: true });
    for (const caller of [other, { ...identity, releaseId: "r0" }])
      expect(await page.request("feature.command", commandParams({ identity: caller }))).toEqual(
        forbidden,
      );
    const settings = bridge(
      {
        surface: "settings.page",
        contributionId: "t3/notes/prefs",
        scope: { environmentId: "env", projectId: "p" },
        fields: [],
        values: {},
        writable: true,
        feature: shared(),
      } as PluginRuntimeMount,
      calls,
    );
    expect(await settings.request("feature.command", commandParams({ identity: other }))).toEqual(
      forbidden,
    );
    expect(await settings.request("feature.command", commandParams())).toMatchObject({ ok: true });
    expect(calls).toEqual(["t3/notes@r1", "t3/notes@r1"]);
  });
});

describe("watches across a page load deadline", () => {
  beforeEach(() => {
    rs.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    rs.useRealTimers();
  });

  /** A page wired to a host whose only handler is a live watch the test drives. */
  function watched(options: { readonly mounted: boolean }) {
    let current: Parameters<typeof context>[0] = {};
    const listeners = new Set<() => void>();
    const server = serverWatch();
    const states: unknown[] = [];
    const sent: Array<{ _tag: string }> = [];
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount: pageMount(context() ?? undefined),
      theme: "light",
      locale: "en",
      handlers: () =>
        featureBridgeHandlers({
          context: () => context(current),
          changes: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          invoke: async () => ({ ok: true, value: null }),
          runners: {
            command: async () => {
              throw new Error("unused");
            },
            watch: (_params, signal, onUpdate) => server.run(signal, onUpdate),
            watchProjectCollection: async () => ({ ok: true, value: undefined }),
          },
        }),
      send: (message) => {
        sent.push(message);
        client.receive(JSON.stringify(message));
      },
      onState: (state) => states.push(state),
    });
    client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    client.post({ _tag: "ready" });
    if (options.mounted) client.post({ _tag: "mounted" });
    const applied: unknown[] = [];
    const held: Array<() => void> = [];
    // The page applies a frame only when the test lets it, so a frame can sit unacknowledged.
    void client.request("feature.watch", watchParams(), undefined, (update) => {
      applied.push(update);
      return new Promise<void>((resolve) => held.push(resolve));
    });
    return {
      host,
      server,
      states,
      applied,
      feeds: () => sent.filter((message) => message._tag === "feed").length,
      responses: () => sent.filter((message) => message._tag === "response").length,
      ackHeld: () => held.splice(0).forEach((resolve) => resolve()),
      revoke: (change: Parameters<typeof context>[0]) => {
        current = change;
        for (const listener of Array.from(listeners)) listener();
      },
      listeners,
    };
  }

  it("keeps a mounted page's watch running past the load deadline", async () => {
    const t = watched({ mounted: true });
    await settle();
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 2);
    const first = t.server.emit("one");
    await settle();
    t.ackHeld();
    await first;
    expect(t.applied).toEqual(["one"]);
    expect(t.server.signal().aborted).toBe(false);
    t.host.dispose();
    expect(t.server.signal().aborted).toBe(true);
  });

  it("ends a watch whose page never mounted at the deadline, even with a frame unacknowledged", async () => {
    const t = watched({ mounted: false });
    await settle();
    const first = t.server.emit("one");
    await settle();
    expect(t.feeds()).toBe(1);
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS);
    // The unacknowledged frame no longer holds the watch, and the watch is gone.
    await first;
    await settle();
    expect(t.server.signal().aborted).toBe(true);
    expect(t.states.at(-1)).toEqual({ status: "failed", reason: "incompatible" });
    // The timed-out page's late acknowledgement and any later frame reach nothing.
    t.ackHeld();
    await t.server.emit("late");
    await settle();
    expect(t.feeds()).toBe(1);
    expect(t.responses()).toBe(0);
    expect(t.listeners.size).toBe(0);
  });

  it.each(["revoke, then deadline", "deadline, then revoke"] as const)(
    "settles once and sends nothing more when %s",
    async (order) => {
      const t = watched({ mounted: false });
      await settle();
      const first = t.server.emit("one");
      await settle();
      const steps = [
        () => t.revoke({ generation: "g2" }),
        () => rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS),
      ];
      for (const step of order === "revoke, then deadline" ? steps : steps.toReversed()) {
        step();
        await settle();
      }
      await first;
      expect(t.server.signal().aborted).toBe(true);
      expect(t.states.filter((state) => (state as { status: string }).status === "failed")).toEqual(
        [{ status: "failed", reason: "incompatible" }],
      );
      t.ackHeld();
      await t.server.emit("late");
      await settle();
      expect(t.feeds()).toBe(1);
      // A revocation first answers the load that asked; once that load timed out, nothing does.
      expect(t.responses()).toBe(order === "revoke, then deadline" ? 1 : 0);
      expect(t.listeners.size).toBe(0);
    },
  );

  it("ends a mounted page's watch on revocation with the reason, before its next frame", async () => {
    const t = watched({ mounted: true });
    await settle();
    const first = t.server.emit("one");
    await settle();
    t.revoke({ canRead: false });
    await settle();
    await first;
    await t.server.emit("after");
    await settle();
    expect(t.feeds()).toBe(1);
    expect(t.server.signal().aborted).toBe(true);
    expect(t.responses()).toBe(1);
    t.host.dispose();
  });
});

describe("feature callers on shared pages", () => {
  it("lets a file preview of several plugins read only its listed views and never command", () => {
    const preview = {
      surface: "file.preview" as const,
      views: [{ pluginId: "t3/notes", releaseId: "r1" }],
      feature: {
        canOperate: true,
        config: { featurePlugins: [{ pluginId: "t3/notes", releaseId: "r1" }] },
      },
    };
    expect(mayCallFeature(preview, identity, "read")).toBe(true);
    expect(mayCallFeature(preview, other, "read")).toBe(false);
    expect(mayCallFeature(preview, identity, "command")).toBe(false);
    expect(mayCallFeature({ ...preview, feature: undefined }, identity, "read")).toBe(false);
  });
});
