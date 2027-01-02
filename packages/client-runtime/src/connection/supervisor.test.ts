import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts/server";
import { describe, expect, it } from "effect-rstest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  managedRelayCredentialWakeups,
  setManagedRelaySession,
} from "../relay/managedRelayState.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import {
  connectionRouteId,
  discoveredRoutes,
  entryWithRoutes,
  mergeLearnedRoutes,
} from "./routes.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
});

const PREPARED_CONNECTION: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

const TEST_RPC_CLIENT = {} as WsRpcProtocolClient;

const LAN_TARGET = new BearerConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  connectionId: "bearer:lan",
});
const LAN_ROUTE = {
  target: LAN_TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LAN_TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "http://192.168.1.10:3773/",
      wsBaseUrl: "ws://192.168.1.10:3773/",
    }),
  ),
} satisfies ConnectionRoute;
const LAN_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  alternateRoutes: [{ target: RELAY_TARGET, profile: Option.none() }],
  enabled: true,
};

const LAN_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  enabled: true,
};

function preparedFor(target: ConnectionTarget): PreparedConnection {
  return { ...PREPARED_CONNECTION, target };
}

function transient(message = "Connection failed.") {
  return new ConnectionTransientError({
    reason: "transport",
    detail: message,
  });
}

function blocked(message = "Authentication required.") {
  return new ConnectionBlockedError({
    reason: "authentication",
    detail: message,
  });
}

function awaitState(
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) {
  return SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const makeHarness = Effect.fn("TestConnectionHarness.make")(function* (options?: {
  readonly networkStatus?: NetworkStatus;
  readonly prepare?: (
    attempt: number,
    target: ConnectionTarget,
  ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  readonly ready?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly release?: (attempt: number) => Effect.Effect<void>;
  readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly configEvents?: Stream.Stream<ServerConfigStreamEvent> | undefined;
  readonly initialConfig?: (attempt: number) => Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly serverGetConfig?: (
    attempt: number,
  ) => Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly checkRoute?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly checkHost?: (prepared: PreparedConnection) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly preflight?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RoutePreflight>;
  readonly inboundFrames?: Effect.Effect<number>;
  readonly awaitingReply?: (attempt: number) => Effect.Effect<boolean>;
  /** How a session the test ends went: broken under it (true), or closed by its host. */
  readonly broke?: boolean;
  readonly appState?: "active" | "background";
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>(
    options?.networkStatus ?? "online",
  );
  const prepareCount = yield* Ref.make(0);
  const sessionCount = yield* Ref.make(0);
  const releaseCount = yield* Ref.make(0);
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({
    sequence: 0,
    reason: "application-active",
  });
  // Only a phone has app state, so only the tests that set one run as a phone.
  let appState: string | undefined = options?.appState;
  const appStateListeners = new Set<(state: string) => void>();
  const closedSessions = yield* Ref.make<
    ReadonlyArray<{
      readonly target: ConnectionTarget;
      readonly closed: Deferred.Deferred<never, ConnectionTransientError>;
    }>
  >([]);

  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });

  const prepare = Effect.fn("TestConnectionDriver.prepare")(function* (target: ConnectionTarget) {
    const attempt = yield* Ref.updateAndGet(prepareCount, (count) => count + 1);
    if (options?.prepare) {
      return yield* options.prepare(attempt, target);
    }
    return PREPARED_CONNECTION;
  });

  const checkRoute = (route: ConnectionRoute) =>
    options?.checkRoute?.(route) ?? Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");

  const connectRoute = Effect.fn("TestConnectionDriver.connectRoute")(function* (
    target: ConnectionTarget,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    const prepared = yield* prepare(target);
    yield* reportProgress({ stage: "opening", prepared });

    const attempt = yield* Ref.updateAndGet(sessionCount, (count) => count + 1);
    const closed = yield* Deferred.make<never, ConnectionTransientError>();
    yield* Ref.update(closedSessions, (sessions) => [...sessions, { target, closed }]);

    const session = yield* Effect.acquireRelease(
      Effect.succeed({
        client: options?.serverGetConfig
          ? ({
              [WS_METHODS.serverGetConfig]: () => options.serverGetConfig!(attempt),
            } as unknown as WsRpcProtocolClient)
          : TEST_RPC_CLIENT,
        initialConfig:
          options?.initialConfig?.(attempt) ??
          Effect.die(new Error("Initial config is not used by supervisor tests.")),
        subscribeServerConfig: () =>
          options?.configEvents ??
          Stream.fromEffect(
            (options?.initialConfig?.(attempt) ?? Effect.never).pipe(Effect.orDie),
          ).pipe(
            Stream.map((config) => ({ version: 1 as const, type: "snapshot" as const, config })),
          ),
        socketOpened: Effect.void,
        ready: options?.ready?.(attempt) ?? Effect.void,
        probe: options?.probe?.(attempt) ?? Effect.void,
        inboundFrames: options?.inboundFrames ?? Effect.succeed(0),
        awaitingReply: options?.awaitingReply?.(attempt) ?? Effect.succeed(false),
        broke: Effect.succeed(options?.broke === true),
        closed: Deferred.await(closed),
      } satisfies RpcSession.RpcSession),
      () =>
        Ref.update(releaseCount, (count) => count + 1).pipe(
          Effect.andThen(options?.release?.(attempt) ?? Effect.void),
        ),
    );

    yield* reportProgress({ stage: "synchronizing", prepared });
    yield* session.ready;
    return { prepared, session } satisfies ConnectionDriver.RouteConnection;
  });

  const connect = Effect.fn("TestConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
    options?: ConnectionDriver.ConnectionConnectOptions,
  ) {
    yield* reportProgress({ stage: "preparing" });
    return yield* ConnectionDriver.connectOverRoutes(
      entry,
      checkRoute,
      (route) => connectRoute(route.target, reportProgress),
      "responsive",
      Effect.sleep,
      options,
    );
  });

  const layerDependencies = Layer.mergeAll(
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(Connectivity.Connectivity, connectivity),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({
        changes: SubscriptionRef.changes(wakeups).pipe(
          Stream.drop(1),
          Stream.map((event) => event.reason),
        ),
        ...(appState === undefined
          ? {}
          : {
              appState: {
                current: () => appState,
                onChange: (listener: (state: string) => void) => {
                  appStateListeners.add(listener);
                  return () => appStateListeners.delete(listener);
                },
              },
            }),
      }),
    ),
    Layer.succeed(
      ConnectionDriver.ConnectionDriver,
      ConnectionDriver.ConnectionDriver.of({
        mintLanCredential: () => Effect.die("Unexpected LAN credential mint."),
        connect,
        preflight: (_entry, route) =>
          options?.preflight?.(route) ??
          checkRoute(route).pipe(
            Effect.map((check): ConnectionDriver.RoutePreflight =>
              check === "answered" ? "ready" : check,
            ),
          ),
        checkHost: (prepared) =>
          options?.checkHost?.(prepared) ??
          Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
      }),
    ),
  );

  return {
    dependencies: layerDependencies,
    prepareCount,
    sessionCount,
    releaseCount,
    setNetworkStatus: (status: NetworkStatus) => SubscriptionRef.set(networkStatus, status),
    setAppState: (state: "active" | "background") =>
      Effect.sync(() => {
        appState = state;
        for (const listener of appStateListeners) listener(state);
      }),
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason,
      })),
    closeLatestSession: Effect.fn("TestConnectionHarness.closeLatestSession")(function* (
      exit: Exit.Exit<never, ConnectionTransientError> = Exit.fail(transient("Session closed.")),
    ) {
      const sessions = yield* Ref.get(closedSessions);
      const latest = sessions.at(-1);
      if (latest) {
        yield* Deferred.done(latest.closed, exit);
      }
    }),
    /** Ends every open session to a matching target at once, as the system does to a route. */
    closeSessionsTo: (matches: (target: ConnectionTarget) => boolean) =>
      Ref.get(closedSessions).pipe(
        Effect.flatMap(
          Effect.forEach(
            (session) =>
              matches(session.target)
                ? Deferred.fail(session.closed, transient("Session closed."))
                : Effect.void,
            { discard: true },
          ),
        ),
      ),
  };
});

describe("EnvironmentSupervisor routes", () => {
  it.effect("reports rejected pairing instead of timeouts on routes sharing that pairing", () =>
    Effect.gen(function* () {
      const routes = mergeLearnedRoutes({
        entry: LAN_ENTRY,
        activeRoute: LAN_ROUTE,
        reported: [{ kind: "lan", httpBaseUrl: "http://192.168.234.1:3773" }],
        allowInsecure: true,
      })!;
      const attempted: string[] = [];
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) => {
          const id = connectionRouteId(target);
          attempted.push(id);
          return Effect.fail(
            id === LAN_TARGET.connectionId
              ? blocked("The environment credential is invalid. Pair again.")
              : transient("Thunderbolt address timed out."),
          );
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make(entryWithRoutes(LAN_ENTRY, routes), {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const state = yield* awaitState(
        supervisor.state,
        (value) => value.phase === "blocked" || value.phase === "backoff",
      );
      expect(attempted).toHaveLength(2);
      expect(state.phase).toBe("blocked");
      expect(state.lastFailure?.detail).toBe("The environment credential is invalid. Pair again.");
    }),
  );

  it.effect("ignores a discovered route removed while its preflight is pending", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      const probed = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(
            route.discovery
              ? "answered"
              : route.target._tag === "RelayConnectionTarget"
                ? "unchecked"
                : "silent",
          ),
        preflight: (route) =>
          route.discovery
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.andThen(Deferred.succeed(checked, undefined)),
                Effect.as("ready"),
              )
            : Effect.succeed("silent"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        probe: () => Deferred.succeed(probed, undefined).pipe(Effect.asVoid),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* supervisor.setDiscoveredRoutes(
        discoveredRoutes(LAN_THEN_RELAY_ENTRY, ["http://192.168.1.22:3773/"]),
      );
      yield* Deferred.await(started);
      yield* supervisor.setDiscoveredRoutes([]);
      yield* Deferred.succeed(finish, undefined);
      yield* Deferred.await(checked);
      yield* supervisor.retryNow;
      yield* Deferred.await(probed);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
    }),
  );

  it.effect("keeps upgrading after the active discovered LAN route is withdrawn", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(
            route.discovery
              ? "answered"
              : route.target._tag === "RelayConnectionTarget"
                ? "unchecked"
                : "silent",
          ),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
      const candidates = discoveredRoutes(LAN_THEN_RELAY_ENTRY, ["http://192.168.1.22:3773/"]);
      yield* supervisor.setDiscoveredRoutes(candidates);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe(`learned:${TARGET.environmentId}:http://192.168.1.22:3773@bearer:lan`);
      yield* supervisor.setDiscoveredRoutes([]);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
      yield* supervisor.setDiscoveredRoutes(
        discoveredRoutes(LAN_THEN_RELAY_ENTRY, ["http://192.168.1.23:3773/"]),
      );
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 3,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe(`learned:${TARGET.environmentId}:http://192.168.1.23:3773@bearer:lan`);
      // Each older session closes once its successor is on screen.
      yield* Effect.yieldNow.pipe(
        Effect.andThen(Ref.get(harness.releaseCount)),
        Effect.repeat({ until: (count) => count === 2 }),
      );
    }),
  );

  it.effect("prefers an answering T3 Connect route over a plain HTTP LAN credential", () =>
    Effect.gen(function* () {
      const tailnetTarget = new BearerConnectionTarget({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        connectionId: "tailnet",
      });
      const tailnetRoute: ConnectionRoute = {
        target: tailnetTarget,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: "tailnet",
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            httpBaseUrl: "https://desk.tail1234.ts.net/",
            wsBaseUrl: "wss://desk.tail1234.ts.net/",
          }),
        ),
      };
      const relayRoute: ConnectionRoute = { target: RELAY_TARGET, profile: Option.none() };
      const saved = entryWithRoutes(
        { target: tailnetTarget, profile: tailnetRoute.profile, enabled: true },
        [tailnetRoute, relayRoute],
      );
      const merged = mergeLearnedRoutes({
        entry: saved,
        activeRoute: tailnetRoute,
        reported: [{ kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" }],
        allowInsecure: true,
        lanCredential: true,
      });
      const entry = entryWithRoutes(saved, merged!);
      const harness = yield* makeHarness({
        checkRoute: (route) => {
          if (route.target._tag === "RelayConnectionTarget") return Effect.succeed("answered");
          const profile = Option.getOrNull(route.profile);
          const http = profile?._tag === "BearerConnectionProfile" ? profile.httpBaseUrl : "";
          return Effect.succeed(http.startsWith("https:") ? "silent" : "answered");
        },
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(entry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
    }),
  );
});

const environmentId = EnvironmentId.make("environment-1");
const RELAY = new RelayConnectionTarget({ environmentId, label: "Host" });
const LEARNED = new BearerConnectionTarget({
  environmentId,
  label: "Host",
  connectionId: "learned:environment-1:https://old.example.test",
});
const RELAY_ENTRY: ConnectionCatalogEntry = {
  target: RELAY,
  profile: Option.none(),
  enabled: true,
};
const LEARNED_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  target: LEARNED,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LEARNED.connectionId,
      environmentId,
      label: "Host",
      httpBaseUrl: "https://old.example.test/",
      wsBaseUrl: "wss://old.example.test/",
      learned: true,
      authorization: "t3-connect",
    }),
  ),
  alternateRoutes: [{ target: RELAY, profile: Option.none() }],
  enabled: true,
};

it.effect("a resume does not adopt a route withdrawn while its replacement connected", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
    const probed = yield* Deferred.make<void>();
    const replacementDialing = yield* Deferred.make<void>();
    const finishReplacement = yield* Deferred.make<void>();
    let dials = 0;

    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: () =>
            Effect.gen(function* () {
              dials += 1;
              const dial = dials;
              // The relay stops answering, so the resume's replacement falls back to the other route.
              const target = dial === 2 ? LEARNED : RELAY;
              if (dial === 2) {
                yield* Deferred.succeed(replacementDialing, undefined);
                yield* Deferred.await(finishReplacement);
              }
              return {
                prepared: {
                  environmentId,
                  label: "Host",
                  httpBaseUrl: "https://host.example.test",
                  socketUrl: "wss://host.example.test/ws",
                  httpAuthorization: null,
                  target,
                },
                session: {
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.void,
                  probe: Deferred.succeed(probed, undefined).pipe(Effect.andThen(Effect.never)),
                  socketOpened: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
                refusedRouteIds: [],
              };
            }),
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
          mintLanCredential: () => Effect.die("Unexpected LAN credential mint."),
        }),
      ),
    );

    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
      initialPreferredRouteId: Option.some(connectionRouteId(RELAY)),
    }).pipe(Effect.provide(dependencies));
    const connected = (generation: number) =>
      SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((state) => state.phase === "connected" && state.generation === generation),
        Stream.runHead,
      );

    yield* connected(1);
    yield* Queue.offer(wakeups, "application-active-probe");
    yield* Deferred.await(probed);
    yield* TestClock.adjust("150 millis");
    yield* Deferred.await(replacementDialing);

    yield* supervisor.updateEntry!(RELAY_ENTRY);
    yield* Deferred.succeed(finishReplacement, undefined);
    yield* connected(2);

    const active = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
    expect(connectionRouteId(active.target)).toBe(connectionRouteId(RELAY));
  }),
);

it.effect("a direct route that stalls during setup is not blamed on T3 Connect", () =>
  Effect.gen(function* () {
    const synchronizing = yield* Deferred.make<void>();
    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: (_entry, reportProgress) =>
            Effect.gen(function* () {
              const prepared = {
                environmentId,
                label: "Host",
                httpBaseUrl: "https://old.example.test",
                socketUrl: "wss://old.example.test/ws",
                httpAuthorization: null,
                target: LEARNED,
              };
              yield* reportProgress({ stage: "preparing", target: LEARNED });
              yield* reportProgress({ stage: "opening", prepared });
              yield* reportProgress({
                stage: "synchronizing",
                prepared,
                session: {
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.never,
                  probe: Effect.never,
                  socketOpened: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
              });
              yield* Deferred.succeed(synchronizing, undefined);
              return yield* Effect.never;
            }),
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
          mintLanCredential: () => Effect.die("Unexpected LAN credential mint."),
        }),
      ),
    );

    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));

    yield* Deferred.await(synchronizing);
    yield* TestClock.adjust("3 minutes");
    const failed = yield* SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter((state) => state.lastFailure !== null),
      Stream.runHead,
    );

    expect(Option.getOrThrow(failed).lastFailure?.message).toBe(
      "Host did not respond during connection setup.",
    );
  }),
);

it.effect("an attempt keeps going when the account loads and restarts when it changes", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const signIn = (accountId: string) =>
      setManagedRelaySession(registry, { accountId, readClerkToken: async () => null });
    const dials = yield* Queue.unbounded<number>();
    let dialed = 0;
    let missesAccount = true;

    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({
          changes: managedRelayCredentialWakeups(registry),
        }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: (_entry, _progress, options) => {
            if (missesAccount) {
              options?.onRouteFailure?.(
                new ConnectionTransientError({ reason: "session-pending", detail: "No account." }),
              );
            }
            return Queue.offer(dials, ++dialed).pipe(Effect.andThen(Effect.never));
          },
          mintLanCredential: () => Effect.die("Unexpected LAN credential mint."),
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );
    yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, { initiallyDesired: true }).pipe(
      Effect.provide(dependencies),
    );
    expect(yield* Queue.take(dials)).toBe(1);

    // The relay route failed for lack of the account, so the attempt starts over with it.
    missesAccount = false;
    signIn("account-1");
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dials)).toBe(2);

    // Every route has what it needs: loading an account again leaves the attempt alone.
    setManagedRelaySession(registry, null);
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dials)).toBe(3);
    signIn("account-1");
    yield* TestClock.adjust("1 second");
    expect(dialed).toBe(3);

    signIn("account-2");
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dials)).toBe(4);
  }),
);

it.effect("signing out ends a direct session that signed in through T3 Connect", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
    let dials = 0;
    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: () => {
            dials += 1;
            if (dials > 1) return Effect.never;
            return Effect.succeed({
              prepared: {
                environmentId,
                label: "Host",
                httpBaseUrl: "https://old.example.test",
                socketUrl: "wss://old.example.test/ws",
                httpAuthorization: null,
                target: LEARNED,
              },
              session: {
                client: {} as WsRpcProtocolClient,
                initialConfig: Effect.never,
                subscribeServerConfig: () => Stream.never,
                ready: Effect.void,
                probe: Effect.never,
                socketOpened: Effect.void,
                inboundFrames: Effect.succeed(0),
                awaitingReply: Effect.succeed(false),
                closed: Effect.never,
              },
              refusedRouteIds: [],
            });
          },
          mintLanCredential: () => Effect.die("Unexpected LAN credential mint."),
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );
    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));
    yield* SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter((state) => state.phase === "connected"),
      Stream.runHead,
    );

    yield* Queue.offer(wakeups, "credentials-changed");
    yield* TestClock.adjust("1 second");
    expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
    expect(dials).toBe(2);
  }),
);

it.effect("checks the old host before a replacement only while the network is the same", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
    const dialed = yield* Queue.unbounded<number>();
    const probed = yield* Queue.unbounded<void>();
    let dials = 0;
    let hostChecks = 0;
    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: () =>
            Queue.offer(dialed, ++dials).pipe(
              Effect.as({
                prepared: {
                  environmentId,
                  label: "Host",
                  httpBaseUrl: "https://host.example.test",
                  socketUrl: "wss://host.example.test/ws",
                  httpAuthorization: null,
                  target: RELAY,
                },
                session: {
                  client: {} as WsRpcProtocolClient,
                  // Keeps the silent socket check, which also asks the host, out of this test.
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.void,
                  probe: Queue.offer(probed, undefined).pipe(Effect.andThen(Effect.never)),
                  socketOpened: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
                refusedRouteIds: [],
              }),
            ),
          preflight: () => Effect.succeed("silent"),
          mintLanCredential: () => Effect.die("Unexpected LAN credential mint."),
          checkHost: () =>
            Effect.suspend(() => {
              hostChecks += 1;
              return Effect.never;
            }),
        }),
      ),
    );
    const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));
    const connected = (generation: number) =>
      SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((state) => state.phase === "connected" && state.generation === generation),
        Stream.runHead,
      );
    yield* connected(1);
    expect(yield* Queue.take(dialed)).toBe(1);

    // The clock stands still: the replacement needs neither a timer nor the old host.
    yield* Queue.offer(wakeups, "network-changed");
    expect(yield* Queue.take(dialed)).toBe(2);
    expect(hostChecks).toBe(0);
    yield* connected(2);

    yield* Queue.clear(probed);
    yield* Queue.offer(wakeups, "application-active-probe");
    yield* Queue.take(probed);
    // The live socket gets 150 ms to answer, and its host then a second.
    yield* TestClock.adjust("150 millis");
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dialed)).toBe(3);
    expect(hostChecks).toBe(3);
  }),
);

function bearerEntry(connectionId: string, httpBaseUrl: string): ConnectionCatalogEntry {
  const target = new BearerConnectionTarget({
    environmentId: EnvironmentId.make(`environment-${connectionId}`),
    label: connectionId,
    connectionId,
  });
  return {
    target,
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId,
        environmentId: target.environmentId,
        label: connectionId,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace("http", "ws"),
      }),
    ),
    enabled: true,
  };
}
const TAILNET_ENTRY = bearerEntry("tailnet", "https://desk.tail1234.ts.net/");
const HOME_LAN_ENTRY = bearerEntry("lan", "http://192.168.1.10:3773/");
const LOOPBACK_PRIMARY_ENTRY: ConnectionCatalogEntry = {
  target: new PrimaryConnectionTarget({
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    httpBaseUrl: "http://127.0.0.1:3773",
    wsBaseUrl: "ws://127.0.0.1:3773",
  }),
  profile: Option.none(),
  enabled: true,
};

type Supervisor = EnvironmentSupervisor.EnvironmentSupervisor["Service"];
type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

/** What a reader would see from here on: each phase, and whether the session went away. */
const watch = Effect.fnUntraced(function* (supervisor: Supervisor) {
  const seen = {
    phases: new Set<string>(),
    sessionGone: false,
    connectedAt: new Map<number, number>(),
  };
  yield* SubscriptionRef.changes(supervisor.state).pipe(
    Stream.runForEach((state) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          seen.phases.add(state.phase);
          if (state.phase === "connected" && !seen.connectedAt.has(state.generation)) {
            seen.connectedAt.set(state.generation, now);
          }
        }),
      ),
    ),
    Effect.forkScoped,
  );
  yield* SubscriptionRef.changes(supervisor.session).pipe(
    Stream.runForEach((session) =>
      Effect.sync(() => {
        if (Option.isNone(session)) seen.sessionGone = true;
      }),
    ),
    Effect.forkScoped,
  );
  return seen;
});

// Run on the clock, so `TestClock.adjust` returns only once the supervisor has handled each step.
const deviceReports = (
  harness: Harness,
  ...steps: ReadonlyArray<readonly [after: Duration.Input, status: NetworkStatus]>
) =>
  Effect.forEach(
    steps,
    ([after, status]) => Effect.sleep(after).pipe(Effect.andThen(harness.setNetworkStatus(status))),
    { discard: true },
  ).pipe(Effect.forkScoped);

const connect = (entry: ConnectionCatalogEntry, harness: Harness) =>
  EnvironmentSupervisor.make(entry, { initiallyDesired: true }).pipe(
    Effect.provide(harness.dependencies),
  );

const toTarget = (_attempt: number, target: ConnectionTarget) =>
  Effect.succeed(preparedFor(target));

describe("EnvironmentSupervisor and a device report that is wrong", () => {
  it.effect("keeps a slow but answering connection through an offline report", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: toTarget,
        probe: () => Effect.sleep("4 seconds"),
      });
      const supervisor = yield* connect(TAILNET_ENTRY, harness);
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const seen = yield* watch(supervisor);

      // The report flips back after 300 ms, then stays wrong for ten seconds.
      yield* deviceReports(harness, ["100 millis", "offline"], ["300 millis", "online"]);
      yield* TestClock.adjust("20 seconds");
      yield* deviceReports(harness, ["100 millis", "offline"], ["10 seconds", "online"]);
      yield* TestClock.adjust("20 seconds");

      expect([...seen.phases]).toEqual(["connected"]);
      expect(seen.sessionGone).toBe(false);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
    }),
  );

  it.effect("drops a connection that never answers, in the time its route allows", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ prepare: toTarget, probe: () => Effect.never });
      const tailnet = yield* connect(TAILNET_ENTRY, harness);
      const lan = yield* connect(HOME_LAN_ENTRY, harness);
      const desktop = yield* connect(LOOPBACK_PRIMARY_ENTRY, harness);
      for (const supervisor of [tailnet, lan, desktop]) {
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      }
      const phase = (supervisor: Supervisor) =>
        SubscriptionRef.get(supervisor.state).pipe(Effect.map((state) => state.phase));

      yield* deviceReports(harness, ["0 millis", "offline"]);
      yield* TestClock.adjust("2900 millis");
      expect(yield* phase(lan)).toBe("connected");
      expect(yield* phase(desktop)).toBe("connected");
      yield* TestClock.adjust("200 millis");
      // A phone with no network waits for it; the desktop's own server is tried regardless.
      expect(yield* phase(lan)).toBe("offline");
      expect((yield* SubscriptionRef.get(desktop.state)).generation).toBe(2);
      expect(yield* phase(tailnet)).toBe("connected");
      yield* TestClock.adjust("11800 millis");
      expect(yield* phase(tailnet)).toBe("connected");
      yield* TestClock.adjust("200 millis");
      expect(yield* phase(tailnet)).toBe("offline");
    }),
  );

  it.effect("races a replacement against a socket that is silent while its host answers", () =>
    Effect.gen(function* () {
      let probes = 0;
      const harness = yield* makeHarness({
        prepare: toTarget,
        // The first check finds a stalled socket that answers after four seconds, the second a dead one.
        probe: () =>
          Effect.suspend(() => ((probes += 1) === 1 ? Effect.sleep("4 seconds") : Effect.never)),
        initialConfig: () => Effect.succeed({} as ServerConfig),
        checkHost: () => Effect.succeed("answered"),
        // Only the session that is live at first is slow to replace.
        ready: (attempt) => (attempt === 2 ? Effect.sleep("10 seconds") : Effect.void),
      });
      const supervisor = yield* connect(TAILNET_ENTRY, harness);
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const seen = yield* watch(supervisor);

      yield* deviceReports(harness, ["100 millis", "offline"], ["300 millis", "online"]);
      yield* TestClock.adjust("20 seconds");
      // The socket answered before its replacement was ready, so it stays.
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);

      yield* deviceReports(harness, ["100 millis", "offline"], ["300 millis", "online"]);
      yield* TestClock.adjust("20 seconds");
      // The dead one is replaced as soon as its host is seen to answer, without a gap on screen.
      expect(seen.connectedAt.get(2)).toBe(21_100);
      expect([...seen.phases]).toEqual(["connected"]);
      expect(seen.sessionGone).toBe(false);
    }),
  );

  it.effect("lets a connection attempt finish through an offline report", () =>
    Effect.gen(function* () {
      const finish = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: toTarget,
        ready: () => Deferred.await(finish),
      });
      const supervisor = yield* connect(TAILNET_ENTRY, harness);
      yield* awaitState(supervisor.state, (state) => state.stage === "synchronizing");
      const seen = yield* watch(supervisor);

      yield* deviceReports(
        harness,
        ["100 millis", "offline"],
        ["300 millis", "online"],
        ["100 millis", "offline"],
      );
      yield* TestClock.adjust("1 second");
      // It finishes while the device still says offline.
      yield* Deferred.succeed(finish, undefined);
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect([...seen.phases]).toEqual(["connecting", "connected"]);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
    }),
  );

  it.effect("ends a stuck attempt by its own time limit, then waits for the network", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ prepare: () => Effect.never });
      const supervisor = yield* connect(TAILNET_ENTRY, harness);
      yield* awaitState(supervisor.state, (state) => state.phase === "connecting");

      yield* deviceReports(harness, ["100 millis", "offline"]);
      yield* TestClock.adjust("14 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connecting");
      yield* TestClock.adjust("4 seconds");
      const state = yield* SubscriptionRef.get(supervisor.state);
      expect(state.phase).toBe("offline");
      expect(state.lastFailure?.reason).toBe("timeout");
    }),
  );
});

describe("EnvironmentSupervisor when the system ends every socket of a route", () => {
  const tailnets = ["studio", "gn100", "gx10"].map((name) =>
    bearerEntry(name, `https://${name}.tail1234.ts.net/`),
  );
  const isTailnet = (target: ConnectionTarget) => connectionRouteId(target) !== "lan";

  it.effect("repairs it in about half a second, unseen, however long the sessions lived", () =>
    Effect.gen(function* () {
      // Every connect takes 300 ms, about what the phone measured to a tailnet host.
      const harness = yield* makeHarness({
        prepare: toTarget,
        ready: () => Effect.sleep("300 millis"),
        broke: true,
      });
      const lan = yield* connect(HOME_LAN_ENTRY, harness);
      const machines = yield* Effect.forEach(tailnets, (entry) => connect(entry, harness));
      yield* TestClock.adjust("1 second");
      const seen = yield* Effect.forEach(machines, watch);
      const lanSeen = yield* watch(lan);

      // As on the phone: after the first, each session is lost before it is 30 seconds old, and
      // the device reports nothing. At the last one it says offline for a moment, wrongly.
      const repairs: Array<number> = [];
      let generation = 1;
      for (const untilNextDrop of [40, 4, 6, 5, 4]) {
        yield* TestClock.adjust(`${untilNextDrop} seconds`);
        const endedAt = yield* Clock.currentTimeMillis;
        yield* harness.closeSessionsTo(isTailnet);
        if (generation === 5) {
          yield* deviceReports(harness, ["100 millis", "offline"], ["150 millis", "online"]);
        }
        yield* TestClock.adjust("20 seconds");
        generation += 1;
        for (const machine of seen) {
          repairs.push((machine.connectedAt.get(generation) ?? Number.NaN) - endedAt);
        }
      }

      expect(repairs).toEqual(repairs.map(() => 550));
      for (const machine of seen) {
        expect([...machine.phases]).toEqual(["connected"]);
        expect(machine.sessionGone).toBe(false);
      }
      expect([...lanSeen.connectedAt.keys()]).toEqual([1]);
    }),
  );

  it.effect("shows the last session when a suspended app returns to dead sockets", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: toTarget,
        ready: () => Effect.sleep("300 millis"),
        broke: true,
        appState: "active",
      });
      const machines = yield* Effect.forEach(tailnets, (entry) => connect(entry, harness));
      yield* TestClock.adjust("1 second");
      const seen = yield* Effect.forEach(machines, watch);

      // The system ends the sockets of the suspended app, which learns it on a background wake.
      yield* harness.setAppState("background");
      yield* TestClock.adjust("90 seconds");
      yield* harness.closeSessionsTo(isTailnet);
      yield* deviceReports(harness, ["100 millis", "offline"], ["150 millis", "online"]);
      yield* TestClock.adjust("5 minutes");
      // A closed app does not dial, and what it last had stays in place.
      expect(yield* Ref.get(harness.sessionCount)).toBe(3);

      const openedAt = yield* Clock.currentTimeMillis;
      yield* harness.setAppState("active");
      yield* harness.wake("application-active-long");
      yield* TestClock.adjust("5 seconds");

      for (const machine of seen) {
        expect((machine.connectedAt.get(2) ?? Number.NaN) - openedAt).toBe(550);
        expect([...machine.phases]).toEqual(["connected"]);
        expect(machine.sessionGone).toBe(false);
      }
    }),
  );

  it.effect("dials at once when the app opens, whatever failed while it was closed", () =>
    Effect.gen(function* () {
      let reachable = true;
      const harness = yield* makeHarness({
        prepare: (_attempt, target) =>
          reachable ? Effect.succeed(preparedFor(target)) : Effect.fail(transient("No path.")),
        broke: true,
        appState: "active",
      });
      const supervisor = yield* connect(TAILNET_ENTRY, harness);
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const seen = yield* watch(supervisor);

      // The socket breaks five seconds after the app is left, while a closed app still
      // connects, and no dial gets through until the app is opened.
      const reopenAfter = Effect.fnUntraced(function* (closedFor: Duration.Input) {
        yield* TestClock.adjust("10 seconds");
        yield* harness.setAppState("background");
        yield* TestClock.adjust("5 seconds");
        reachable = false;
        yield* harness.closeLatestSession();
        yield* TestClock.adjust(closedFor);
        const dials = yield* Ref.get(harness.prepareCount);
        reachable = true;
        const openedAt = yield* Clock.currentTimeMillis;
        yield* harness.setAppState("active");
        yield* harness.wake("application-active-long");
        yield* TestClock.adjust("1 second");
        return { dials, openedAt };
      });

      // Opened while the retry ladder waits out its 8 seconds.
      const early = yield* reopenAfter("10 seconds");
      expect(early.dials).toBe(4);
      expect(seen.connectedAt.get(2)).toBe(early.openedAt);
      // Opened long after it stopped trying.
      const late = yield* reopenAfter("5 minutes");
      expect(seen.connectedAt.get(3)).toBe(late.openedAt);
    }),
  );

  it.effect("backs off when sessions break young, or when the host closes them", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ prepare: toTarget, broke: true });
      const supervisor = yield* connect(TAILNET_ENTRY, harness);
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const seen = yield* watch(supervisor);

      // Each of the first four sessions breaks a second after it comes up.
      yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((state) => state.phase === "connected"),
        Stream.changesWith((previous, next) => previous.generation === next.generation),
        Stream.take(4),
        Stream.runForEach(() =>
          Effect.sleep("1 second").pipe(Effect.andThen(harness.closeLatestSession())),
        ),
        Effect.forkScoped,
      );
      yield* TestClock.adjust("60 seconds");

      // Almost at once after the first loss, then the ladder's 4, 8 and 16 seconds.
      const starts = [...seen.connectedAt.values()];
      expect(starts.slice(1).map((at, index) => at - starts[index]!)).toEqual([
        1_250, 5_000, 9_000, 17_000,
      ]);
      expect(seen.phases.has("backoff")).toBe(true);

      // A host that closes a session that had worked for a minute is restarting: no redial beside.
      const closing = yield* makeHarness({ prepare: toTarget });
      const restarted = yield* connect(HOME_LAN_ENTRY, closing);
      yield* awaitState(restarted.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("1 minute");
      yield* closing.closeLatestSession();
      yield* awaitState(restarted.state, (state) => state.phase === "backoff");
    }),
  );
});
