import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PluginSubscriptionError,
  type PluginProjectCollectionWatchFrame,
  type PluginProjectCollectionWatchInput,
  type PluginSubscriptionFrame,
  type PluginSubscriptionInput,
  type ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  defineFeatureSubscription,
  type FeatureSubscriptionUpdate,
} from "@t3tools/plugin-api/feature-subscription";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as RpcClientError from "effect/rpc/RpcClientError";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "./protocol.ts";
import type { RpcSession } from "./session.ts";
import {
  followEnvironmentWatch,
  resolveFeatureSubscription,
  resolveProjectCollectionWatch,
  watchFeatureSubscription,
  watchProjectCollection,
} from "./featureSubscriptions.ts";

const identity = { pluginId: "example/index", releaseId: "v1", hostApiVersion: "1" };
const scope = {
  environmentId: EnvironmentId.make("environment-a"),
  projectId: ProjectId.make("project-a"),
  threadId: ThreadId.make("thread-a"),
};
const subscription = defineFeatureSubscription({
  localId: "progress",
  version: "1",
  domainId: "index",
  state: Schema.Struct({ completed: Schema.NumberFromString.check(Schema.isFinite()) }),
});
const plugin: ServerFeaturePlugin = {
  ...identity,
  available: true,
  generation: "generation-a",
  operations: [],
  domains: [{ localId: "index", stateVersion: 1, commands: [] }],
  subscriptions: [{ localId: "progress", version: "1", domainId: "index" }],
};
const config: ServerConfig = {
  environment: {
    environmentId: scope.environmentId,
    label: "A",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true, connectionProbe: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
  featurePlugins: [plugin],
};

function session(
  handler: (
    input: PluginSubscriptionInput,
  ) => Stream.Stream<
    PluginSubscriptionFrame,
    PluginSubscriptionError | RpcClientError.RpcClientError
  >,
  initialConfig = config,
): RpcSession {
  return {
    client: { [WS_METHODS.pluginsSubscribe]: handler } as unknown as WsRpcProtocolClient,
    initialConfig: Effect.succeed(initialConfig),
    subscribeServerConfig: () => Stream.empty,
    socketOpened: Effect.void,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const harness = Effect.fn("FeatureSubscriptionsTest.harness")(function* (initial: RpcSession) {
  const activeSession = yield* SubscriptionRef.make(Option.some(initial));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: scope.environmentId,
      label: "A",
      httpBaseUrl: "https://a.example.test",
      wsBaseUrl: "wss://a.example.test",
    }),
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: activeSession,
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
    setDiscoveredRoutes: () => Effect.void,
  });
  return { activeSession, supervisor };
});

function frame(
  input: PluginSubscriptionInput,
  revision: number,
  type: "snapshot" | "resume" | "update" = "snapshot",
): PluginSubscriptionFrame {
  return {
    type,
    requestId: input.requestId,
    cursor: `cursor-${revision}`,
    snapshot: {
      pluginId: identity.pluginId,
      domainId: "index",
      scope,
      stateVersion: 1,
      revision,
      state: { completed: String(revision) },
      relations: [],
    },
    events: [],
  };
}

describe("feature subscriptions", () => {
  it.effect(
    "resumes a project collection from the last applied revision and resyncs on a new generation",
    () =>
      Effect.gen(function* () {
        expect(resolveProjectCollectionWatch(config, identity, "facts", scope)).toEqual({
          available: false,
          code: "incompatible",
        });
        const requests = yield* Queue.unbounded<PluginProjectCollectionWatchInput>();
        const frames = yield* Queue.unbounded<
          PluginProjectCollectionWatchFrame | PluginSubscriptionError
        >();
        const applied = yield* Queue.unbounded<{
          frame: PluginProjectCollectionWatchFrame;
          signal: AbortSignal;
        }>();
        const pending = Promise.withResolvers<void>();
        const createSession = (generation: string) => ({
          ...session(() => Stream.never, {
            ...config,
            featurePlugins: [{ ...plugin, generation, projectStorageWatch: ["facts"] }],
          }),
          client: {
            [WS_METHODS.pluginsWatchProjectCollection]: (
              input: PluginProjectCollectionWatchInput,
            ) =>
              Stream.unwrap(
                Queue.offer(requests, input).pipe(
                  Effect.as(
                    Stream.fromQueue(frames).pipe(
                      Stream.mapEffect((frame) =>
                        "_tag" in frame ? Effect.fail(frame) : Effect.succeed(frame),
                      ),
                    ),
                  ),
                ),
              ),
          } as unknown as WsRpcProtocolClient,
        });
        const { activeSession, supervisor } = yield* harness(createSession("generation-a"));
        let requestId = 0;
        const watcher = yield* watchProjectCollection(identity, "facts", {
          scope,
          createRequestId: () => `request-${++requestId}`,
          onUpdate: (frame, { signal }) => {
            Queue.offerUnsafe(applied, { frame, signal });
            if (frame.type === "update") return pending.promise;
          },
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
        const initial = yield* Queue.take(requests);
        expect(initial).toMatchObject({ collectionId: "facts", scope, generation: "generation-a" });
        yield* Queue.offer(frames, {
          type: "snapshot",
          revision: 1,
          cursor: "cursor-1",
          requestId: initial.requestId,
        });
        expect((yield* Queue.take(applied)).frame).toMatchObject({ type: "snapshot", revision: 1 });
        yield* Queue.offer(frames, {
          type: "update",
          revision: 2,
          cursor: "cursor-2",
          requestId: initial.requestId,
        });
        const stale = yield* Queue.take(applied);
        yield* SubscriptionRef.set(activeSession, Option.some(createSession("generation-a")));
        const resumed = yield* Queue.take(requests);
        expect(stale.signal.aborted).toBe(true);
        expect(resumed.cursor).toBe("cursor-1");
        pending.resolve();
        yield* Queue.offer(frames, {
          type: "resume",
          revision: 3,
          cursor: "cursor-3",
          requestId: resumed.requestId,
        });
        expect((yield* Queue.take(applied)).frame).toMatchObject({ type: "resume", revision: 3 });

        yield* SubscriptionRef.set(activeSession, Option.some(createSession("generation-b")));
        const switched = yield* Queue.take(requests);
        expect(switched.generation).toBe("generation-b");
        expect(switched.cursor).toBeDefined();
        yield* Queue.offer(frames, {
          type: "resync",
          reason: "invalid-cursor",
          requestId: switched.requestId,
        });
        expect((yield* Queue.take(applied)).frame.type).toBe("resync");
        const fresh = yield* Queue.take(requests);
        expect(fresh.cursor).toBeUndefined();
        yield* Queue.offer(frames, {
          type: "snapshot",
          revision: 0,
          cursor: "fresh-cursor",
          requestId: fresh.requestId,
        });
        expect((yield* Queue.take(applied)).frame).toMatchObject({ type: "snapshot", revision: 0 });
        yield* Queue.offer(
          frames,
          new PluginSubscriptionError({
            requestId: fresh.requestId,
            code: "forbidden",
            retryable: false,
          }),
        );
        expect(yield* Fiber.join(watcher)).toEqual({
          ok: false,
          code: "forbidden",
          retryable: false,
        });
      }),
  );

  it.effect("lets the shared transport recover a failed stream on the same session", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<PluginSubscriptionInput>();
      const applied = yield* Queue.unbounded<FeatureSubscriptionUpdate<{ completed: number }>>();
      let calls = 0;
      const transportFailure = new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "stream closed",
          cause: new Error("stream closed"),
        }),
      });
      const { supervisor } = yield* harness(
        session((input) => {
          calls++;
          Queue.offerUnsafe(requests, input);
          return calls === 1
            ? Stream.fail(transportFailure)
            : Stream.succeed(frame(input, 1)).pipe(Stream.concat(Stream.never));
        }),
      );
      let nextRequest = 0;
      const watcher = yield* watchFeatureSubscription(identity, subscription, {
        scope,
        createRequestId: () => `request-${++nextRequest}`,
        onUpdate: (update) => {
          Queue.offerUnsafe(applied, update);
        },
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      const first = yield* Queue.take(requests);
      yield* TestClock.adjust("2 seconds");
      const resumed = yield* Queue.take(requests);
      expect(resumed.requestId).not.toBe(first.requestId);
      expect(resumed.cursor).toBeUndefined();
      expect((yield* Queue.take(applied)).type).toBe("snapshot");
      expect(calls).toBe(2);
      yield* Fiber.interrupt(watcher);
    }),
  );

  it.effect("subscribes to a plugin that became available after the session's first config", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<PluginSubscriptionInput>();
      const { generation: _generation, ...starting } = { ...plugin, available: false };
      const { supervisor } = yield* harness({
        ...session(
          (input) => {
            Queue.offerUnsafe(requests, input);
            return Stream.never;
          },
          { ...config, featurePlugins: [starting] },
        ),
        subscribeServerConfig: () =>
          Stream.succeed({ version: 1 as const, type: "snapshot" as const, config }),
      });
      const watcher = yield* watchFeatureSubscription(identity, subscription, {
        scope,
        createRequestId: () => "request-1",
        onUpdate: () => {},
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      expect((yield* Queue.take(requests)).generation).toBe("generation-a");
      yield* Fiber.interrupt(watcher);
    }),
  );

  it.effect("fences overlapping session replacements and resumes only the last applied batch", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<PluginSubscriptionInput>();
      const firstFrames = yield* Queue.unbounded<PluginSubscriptionFrame>();
      const secondFrames = yield* Queue.unbounded<PluginSubscriptionFrame>();
      const thirdFrames = yield* Queue.unbounded<PluginSubscriptionFrame>();
      const applied = yield* Queue.unbounded<{
        update: FeatureSubscriptionUpdate<{ completed: number }>;
        signal: AbortSignal;
      }>();
      const pending = Promise.withResolvers<void>();
      const pendingSecond = Promise.withResolvers<void>();
      const first = session((input) =>
        Stream.unwrap(Queue.offer(requests, input).pipe(Effect.as(Stream.fromQueue(firstFrames)))),
      );
      const second = session(
        (input) =>
          Stream.unwrap(
            Queue.offer(requests, input).pipe(Effect.as(Stream.fromQueue(secondFrames))),
          ),
        { ...config, featurePlugins: [{ ...plugin, generation: "generation-b" }] },
      );
      const third = session(
        (input) =>
          Stream.unwrap(
            Queue.offer(requests, input).pipe(Effect.as(Stream.fromQueue(thirdFrames))),
          ),
        { ...config, featurePlugins: [{ ...plugin, generation: "generation-c" }] },
      );
      const { activeSession, supervisor } = yield* harness(first);
      let nextRequest = 0;
      const watcher = yield* watchFeatureSubscription(identity, subscription, {
        scope,
        createRequestId: () => `request-${++nextRequest}`,
        onUpdate: async (update, context) => {
          Queue.offerUnsafe(applied, { update, signal: context.signal });
          if (update.type !== "resync" && update.snapshot.revision === 2) await pending.promise;
          if (update.type !== "resync" && update.snapshot.revision === 3)
            await pendingSecond.promise;
        },
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      const initial = yield* Queue.take(requests);
      expect(initial.generation).toBe("generation-a");
      yield* Queue.offer(firstFrames, frame(initial, 1));
      expect((yield* Queue.take(applied)).update).toMatchObject({
        snapshot: { state: { completed: 1 } },
      });
      yield* Queue.offer(firstFrames, frame(initial, 2, "update"));
      const stale = yield* Queue.take(applied);
      yield* SubscriptionRef.set(activeSession, Option.some(second));
      const resumed = yield* Queue.take(requests);
      expect(stale.signal.aborted).toBe(true);
      expect(resumed).toMatchObject({ generation: "generation-b", cursor: "cursor-1" });
      expect(resumed.requestId).not.toBe(initial.requestId);
      yield* Queue.offer(secondFrames, frame(resumed, 3, "resume"));
      const staleSecond = yield* Queue.take(applied);
      expect(staleSecond.signal.aborted).toBe(false);
      expect(staleSecond.update).toMatchObject({
        type: "resume",
        snapshot: { state: { completed: 3 } },
      });
      yield* SubscriptionRef.set(activeSession, Option.some(third));
      const resumedAgain = yield* Queue.take(requests);
      expect(staleSecond.signal.aborted).toBe(true);
      expect(resumedAgain).toMatchObject({ generation: "generation-c", cursor: "cursor-1" });
      yield* Queue.offer(thirdFrames, frame(resumedAgain, 4, "resume"));
      const latest = yield* Queue.take(applied);
      expect(latest.signal.aborted).toBe(false);
      expect(latest.update).toMatchObject({
        type: "resume",
        snapshot: { state: { completed: 4 } },
      });
      pending.resolve();
      pendingSecond.resolve();
      yield* Fiber.interrupt(watcher);
    }),
  );

  it.effect("moves a watch to the supervisor that replaces a changed saved connection", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<PluginSubscriptionInput>();
      const firstFrames = yield* Queue.unbounded<PluginSubscriptionFrame>();
      const secondFrames = yield* Queue.unbounded<PluginSubscriptionFrame>();
      const applied = yield* Queue.unbounded<FeatureSubscriptionUpdate<unknown>>();
      const open = (frames: Queue.Queue<PluginSubscriptionFrame>) =>
        session((input) =>
          Stream.unwrap(Queue.offer(requests, input).pipe(Effect.as(Stream.fromQueue(frames)))),
        );
      const first = yield* harness(open(firstFrames));
      const second = yield* harness(open(secondFrames));
      const current = yield* SubscriptionRef.make(first.supervisor);
      const registry = {
        state: () => Effect.succeed(AVAILABLE_CONNECTION_STATE),
        followStream: <A, E, R>(_environmentId: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          SubscriptionRef.changes(current).pipe(
            Stream.switchMap((supervisor) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            ),
          ),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      let nextRequest = 0;
      const watcher = yield* followEnvironmentWatch(
        scope.environmentId,
        {
          scope,
          createRequestId: () => `request-${++nextRequest}`,
          onUpdate: (update: FeatureSubscriptionUpdate<unknown>) => {
            Queue.offerUnsafe(applied, update);
          },
        },
        (options) => watchFeatureSubscription(identity, subscription, options),
      ).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.forkChild,
      );
      const initial = yield* Queue.take(requests);
      yield* Queue.offer(firstFrames, frame(initial, 1));
      yield* Queue.offer(firstFrames, frame(initial, 2, "update"));
      expect(yield* Queue.take(applied)).toMatchObject({ type: "snapshot" });
      expect(yield* Queue.take(applied)).toMatchObject({ type: "update" });
      // The registry closes the old supervisor, so it never opens another session.
      yield* SubscriptionRef.set(first.activeSession, Option.none());
      yield* SubscriptionRef.set(current, second.supervisor);
      const resumed = yield* Queue.take(requests);
      expect(resumed).toMatchObject({ cursor: "cursor-2" });
      yield* Queue.offer(secondFrames, frame(resumed, 3, "resume"));
      expect(yield* Queue.take(applied)).toMatchObject({
        type: "resume",
        snapshot: { state: { completed: 3 } },
      });
      yield* Fiber.interrupt(watcher);
    }),
  );

  it.effect("resumes past a frame only once its own attempt applied it", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<PluginSubscriptionInput>();
      const queues = [
        yield* Queue.unbounded<PluginSubscriptionFrame>(),
        yield* Queue.unbounded<PluginSubscriptionFrame>(),
        yield* Queue.unbounded<PluginSubscriptionFrame>(),
      ] as const;
      const started = yield* Queue.unbounded<AbortSignal>();
      const open = (frames: Queue.Queue<PluginSubscriptionFrame>) =>
        session((input) =>
          Stream.unwrap(Queue.offer(requests, input).pipe(Effect.as(Stream.fromQueue(frames)))),
        );
      const [first, second, third] = [
        yield* harness(open(queues[0])),
        yield* harness(open(queues[1])),
        yield* harness(open(queues[2])),
      ];
      const current = yield* SubscriptionRef.make(first.supervisor);
      const registry = {
        state: () => Effect.succeed(AVAILABLE_CONNECTION_STATE),
        followStream: <A, E, R>(_environmentId: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          SubscriptionRef.changes(current).pipe(
            Stream.switchMap((supervisor) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            ),
          ),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      const held = Promise.withResolvers<void>();
      let dropped: Promise<void> | undefined;
      let nextRequest = 0;
      const watcher = yield* followEnvironmentWatch(
        scope.environmentId,
        {
          scope,
          createRequestId: () => `request-${++nextRequest}`,
          onUpdate: (
            update: FeatureSubscriptionUpdate<unknown>,
            context: { readonly signal: AbortSignal },
          ) => {
            Queue.offerUnsafe(started, context.signal);
            // The caller drops a frame whose attempt was cancelled while it waited.
            if (update.type === "resync" || update.snapshot.revision !== 2) return;
            dropped = held.promise;
            return dropped;
          },
        },
        (options) => watchFeatureSubscription(identity, subscription, options),
      ).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.forkChild,
      );
      const initial = yield* Queue.take(requests);
      yield* Queue.offer(queues[0], frame(initial, 1));
      yield* Queue.take(started);
      yield* Queue.offer(queues[0], frame(initial, 2, "update"));
      const stale = yield* Queue.take(started);
      yield* SubscriptionRef.set(first.activeSession, Option.none());
      yield* SubscriptionRef.set(current, second.supervisor);
      expect(yield* Queue.take(requests)).toMatchObject({ cursor: "cursor-1" });
      expect(stale.aborted).toBe(true);
      // The cancelled callback finishes only after the watch has moved to the next connection.
      held.resolve();
      // Runs after every reaction the watch attached to the dropped callback's promise.
      yield* Effect.promise(() => dropped!.then(() => undefined));
      yield* SubscriptionRef.set(second.activeSession, Option.none());
      yield* SubscriptionRef.set(current, third.supervisor);
      expect(yield* Queue.take(requests)).toMatchObject({ cursor: "cursor-1" });
      yield* Fiber.interrupt(watcher);
    }),
  );

  it.effect("resyncs expired and overflowing observers, then rejects a foreign-scope update", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<PluginSubscriptionInput>();
      const frames = yield* Queue.unbounded<PluginSubscriptionFrame>();
      const applied = yield* Queue.unbounded<FeatureSubscriptionUpdate<{ completed: number }>>();
      const current = session((input) =>
        Stream.unwrap(Queue.offer(requests, input).pipe(Effect.as(Stream.fromQueue(frames)))),
      );
      const { supervisor } = yield* harness(current);
      let nextRequest = 0;
      const watcher = yield* watchFeatureSubscription(identity, subscription, {
        scope,
        cursor: "expired-cursor",
        createRequestId: () => `request-${++nextRequest}`,
        onUpdate: (update) => {
          Queue.offerUnsafe(applied, update);
        },
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      const expired = yield* Queue.take(requests);
      yield* Queue.offer(frames, {
        type: "resync",
        requestId: expired.requestId,
        reason: "expired",
      });
      expect((yield* Queue.take(applied)).type).toBe("resync");
      const restarted = yield* Queue.take(requests);
      expect(restarted.cursor).toBeUndefined();
      expect(restarted.requestId).not.toBe(expired.requestId);
      yield* Queue.offer(frames, frame(restarted, 4));
      expect((yield* Queue.take(applied)).type).toBe("snapshot");
      yield* Queue.offer(frames, {
        type: "resync",
        requestId: restarted.requestId,
        reason: "overflow",
      });
      expect((yield* Queue.take(applied)).type).toBe("resync");
      const refreshed = yield* Queue.take(requests);
      expect(refreshed.cursor).toBeUndefined();
      yield* Queue.offer(frames, frame(refreshed, 5));
      expect((yield* Queue.take(applied)).type).toBe("snapshot");
      const wrong = frame(refreshed, 6, "update");
      if (wrong.type === "resync") throw new Error("expected data frame");
      yield* Queue.offer(frames, {
        ...wrong,
        snapshot: {
          ...wrong.snapshot,
          scope: { ...scope, environmentId: EnvironmentId.make("environment-b") },
        },
      });
      expect(yield* Fiber.join(watcher)).toEqual({
        ok: false,
        code: "invalid-scope",
        retryable: false,
      });
      expect(yield* Queue.size(applied)).toBe(0);
    }),
  );

  it.effect(
    "does not open transport for unsupported releases, domains, scopes or malformed cursors",
    () =>
      Effect.gen(function* () {
        for (const [advertised, owner, cursor, code] of [
          [{ ...config, featurePlugins: [] }, scope, undefined, "unavailable"],
          [
            { ...config, featurePlugins: [{ ...plugin, releaseId: "v2" }] },
            scope,
            undefined,
            "incompatible",
          ],
          [
            { ...config, featurePlugins: [{ ...plugin, subscriptions: [] }] },
            scope,
            undefined,
            "incompatible",
          ],
          [
            { ...config, featurePlugins: [{ ...plugin, domains: [] }] },
            scope,
            undefined,
            "incompatible",
          ],
          [
            config,
            { ...scope, environmentId: EnvironmentId.make("environment-b") },
            undefined,
            "invalid-scope",
          ],
          [config, scope, "x".repeat(2049), "invalid-input"],
        ] as const) {
          let calls = 0;
          const { supervisor } = yield* harness(
            session(() => {
              calls++;
              return Stream.never;
            }, advertised),
          );
          const result = yield* watchFeatureSubscription(identity, subscription, {
            scope: owner,
            ...(cursor === undefined ? {} : { cursor }),
            createRequestId: () => "request",
            onUpdate: () => {
              throw new Error("No update expected");
            },
          }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
          expect(result).toMatchObject({ ok: false, code });
          expect(calls).toBe(0);
        }
        expect(resolveFeatureSubscription(config, identity, subscription, scope)).toEqual({
          available: true,
          generation: "generation-a",
          stateVersion: 1,
        });
      }),
  );

  it.effect("fails closed on invalid codecs, correlation and opening frames", () =>
    Effect.gen(function* () {
      for (const corrupt of [
        (input: PluginSubscriptionInput) => ({ ...frame(input, 1), requestId: "another-request" }),
        (input: PluginSubscriptionInput) => frame(input, 1, "update"),
        (input: PluginSubscriptionInput) => {
          const update = frame(input, 1);
          if (update.type === "resync") throw new Error("expected data");
          return {
            ...update,
            snapshot: { ...update.snapshot, state: { completed: "not-a-number" } },
          };
        },
      ]) {
        let deliveries = 0;
        const { supervisor } = yield* harness(
          session((input) => Stream.succeed(corrupt(input) as PluginSubscriptionFrame)),
        );
        const result = yield* watchFeatureSubscription(identity, subscription, {
          scope,
          createRequestId: () => "request",
          onUpdate: () => {
            deliveries++;
          },
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        expect(result).toEqual({ ok: false, code: "internal", retryable: false });
        expect(deliveries).toBe(0);
      }
    }),
  );

  it.effect("rejects another resync before receiving the fresh snapshot", () =>
    Effect.gen(function* () {
      const requests: PluginSubscriptionInput[] = [];
      const updates: FeatureSubscriptionUpdate<{ completed: number }>[] = [];
      const { supervisor } = yield* harness(
        session((input) => {
          requests.push(input);
          return Stream.succeed({
            type: "resync",
            requestId: input.requestId,
            reason: "expired",
          });
        }),
      );
      let nextRequest = 0;
      const result = yield* watchFeatureSubscription(identity, subscription, {
        scope,
        cursor: "previous-cursor",
        createRequestId: () => `request-${++nextRequest}`,
        onUpdate: (update) => {
          updates.push(update);
        },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      expect(result).toEqual({ ok: false, code: "internal", retryable: false });
      expect(requests.map(({ requestId, cursor }) => ({ requestId, cursor }))).toEqual([
        { requestId: "request-1", cursor: "previous-cursor" },
        { requestId: "request-2", cursor: undefined },
      ]);
      expect(updates).toEqual([{ type: "resync", requestId: "request-1", reason: "expired" }]);
    }),
  );

  it.effect("stops on a correlated authorization failure without restarting the stream", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { supervisor } = yield* harness(
        session((input) => {
          calls++;
          return Stream.fail(
            new PluginSubscriptionError({
              requestId: input.requestId,
              code: "forbidden",
              retryable: false,
            }),
          );
        }),
      );
      const result = yield* watchFeatureSubscription(identity, subscription, {
        scope,
        createRequestId: () => "request",
        onUpdate: () => {
          throw new Error("No update expected");
        },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      expect(result).toEqual({ ok: false, code: "forbidden", retryable: false });
      expect(calls).toBe(1);
    }),
  );
});
