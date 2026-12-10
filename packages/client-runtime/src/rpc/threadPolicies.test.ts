import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  ThreadPolicyOperationError,
  ThreadPolicyRefusal,
  type ServerConfig,
  type ThreadPolicyReadInput,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
  type ThreadPolicyRecoveryResult,
  type ThreadPolicyState,
} from "@t3tools/contracts";
import type { FeatureThreadPolicyRebindRequest } from "@t3tools/plugin-api/feature-client";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard, scopeRequiredError } from "./client.ts";
import type { WsRpcProtocolClient } from "./protocol.ts";
import type { RpcSession } from "./session.ts";
import {
  readFeatureThreadPolicy,
  rebindFeatureThreadPolicy,
  recoverFeatureThreadPolicy,
} from "./threadPolicies.ts";

const scope = { environmentId: "environment-a", projectId: "project-a", threadId: "thread-a" };
const selection = {
  kind: { pluginId: "test/policy", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: { label: "Review" },
};
const request: FeatureThreadPolicyRebindRequest = {
  scope,
  commandId: "policy-command-a",
  expectedBindingRevision: 1,
  selection,
};
const committed: ThreadPolicyRebindResult = {
  status: "committed",
  commandId: CommandId.make(request.commandId),
  binding: { ...selection, revision: 2 },
  sequence: 17,
  replayed: false,
};
const config: ServerConfig = {
  environment: {
    environmentId: EnvironmentId.make(scope.environmentId),
    label: "Environment A",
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
    otlpLogsEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
  featurePlugins: [],
};

interface Handlers {
  readonly read?: (
    input: ThreadPolicyReadInput,
  ) => Effect.Effect<ThreadPolicyState, ThreadPolicyOperationError>;
  readonly rebind?: (
    input: ThreadPolicyRebindRequest,
  ) => Effect.Effect<ThreadPolicyRebindResult, ThreadPolicyOperationError>;
  readonly recover?: (
    input: ThreadPolicyRebindRequest,
  ) => Effect.Effect<ThreadPolicyRecoveryResult, ThreadPolicyOperationError>;
}

function session(
  handlers: Handlers = {},
  initialConfig: Effect.Effect<ServerConfig> = Effect.succeed(config),
): RpcSession {
  return {
    client: {
      [ORCHESTRATION_V2_WS_METHODS.getScopedThreadPolicy]: handlers.read,
      [ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy]: handlers.rebind,
      [ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicy]: handlers.recover,
    } as unknown as WsRpcProtocolClient,
    initialConfig,
    subscribeServerConfig: () => Stream.empty,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const makeHarness = Effect.fn("ThreadPoliciesTest.makeHarness")(function* (initial: RpcSession) {
  const activeSession = yield* SubscriptionRef.make(Option.some(initial));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: config.environment.environmentId,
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
  });
  return { activeSession, supervisor };
});

describe("scoped thread policy client", () => {
  it.effect("reads unavailable policy state and history without a loaded plugin", () =>
    Effect.gen(function* () {
      const reads: ThreadPolicyReadInput[] = [];
      const state: ThreadPolicyState = {
        binding: committed.binding,
        availability: { available: false, reason: "unavailable" },
        history: {
          entries: [
            { binding: BUILTIN_CHAT_POLICY_BINDING, selectedAt: "2026-11-30T00:00:00.000Z" },
          ],
          nextBeforeRevision: null,
        },
      };
      const current = session({
        read: (input) => {
          reads.push(input);
          return Effect.succeed(state);
        },
      });
      const { supervisor } = yield* makeHarness(current);
      const result = yield* readFeatureThreadPolicy(
        { scope, beforeRevision: 2, limit: 10 },
        { expectedSession: current },
      ).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
      );
      expect(result).toEqual({ ok: true, value: state });
      expect(reads).toEqual([{ scope, beforeRevision: 2, limit: 10 }]);
    }),
  );

  it.effect(
    "recovers an exact request without resending a mutation or returning the current binding",
    () =>
      Effect.gen(function* () {
        const writes: ThreadPolicyRebindRequest[] = [];
        const recoveries: ThreadPolicyRebindRequest[] = [];
        const currentBinding = { ...BUILTIN_CHAT_POLICY_BINDING, revision: 3 };
        const { replayed: _replayed, ...receipt } = committed;
        const current = session({
          rebind: (input) => {
            writes.push(input);
            return Effect.succeed(committed);
          },
          read: () =>
            Effect.succeed({
              binding: currentBinding,
              availability: { available: true },
              history: { entries: [], nextBeforeRevision: null },
            }),
          recover: (input) => {
            recoveries.push(input);
            return Effect.succeed(
              input.commandId === request.commandId
                ? receipt
                : { status: "missing", commandId: input.commandId },
            );
          },
        });
        const { supervisor } = yield* makeHarness(current);
        const results = yield* Effect.gen(function* () {
          const first = yield* rebindFeatureThreadPolicy(request, { expectedSession: current });
          const recovered = yield* recoverFeatureThreadPolicy(request, {
            expectedSession: current,
          });
          const missing = yield* recoverFeatureThreadPolicy({
            ...request,
            commandId: "not-committed",
          });
          const latest = yield* readFeatureThreadPolicy({ scope });
          return { first, recovered, missing, latest };
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        );
        expect(results.first).toEqual({ ok: true, value: committed });
        expect(results.recovered).toEqual({ ok: true, value: receipt });
        expect(results.missing).toEqual({
          ok: true,
          value: { status: "missing", commandId: "not-committed" },
        });
        expect(results.latest).toMatchObject({ ok: true, value: { binding: currentBinding } });
        expect(writes).toEqual([request]);
        expect(recoveries).toEqual([request, { ...request, commandId: "not-committed" }]);
      }),
  );

  it.effect(
    "rejects invalid request boundaries and stale sessions before a mutation can dispatch",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const current = session({
          rebind: () => {
            calls++;
            return Effect.succeed(committed);
          },
        });
        const { supervisor } = yield* makeHarness(current);
        for (const [input, options, code] of [
          [
            { ...request, scope: { ...scope, environmentId: "environment-b" } },
            {},
            "invalid-scope",
          ],
          [{ ...request, scope: { ...scope, projectId: "" } }, {}, "invalid-scope"],
          [{ ...request, expectedBindingRevision: 0 }, {}, "invalid-input"],
          [{ ...request, selection: { ...selection, configVersion: 0 } }, {}, "invalid-input"],
          [
            { ...request, selection: { ...selection, config: { threshold: Number.NaN } } },
            {},
            "invalid-input",
          ],
          [request, { expectedSession: session() }, "unavailable"],
          [request, { deadlineMs: 30_001 }, "invalid-input"],
        ] as const) {
          expect(
            yield* rebindFeatureThreadPolicy(input, options).pipe(
              Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
              Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
            ),
          ).toMatchObject({ ok: false, code, uncertain: false });
        }
        expect(calls).toBe(0);
      }),
  );

  it.effect(
    "retains the original request when caller state changes while configuration is pending",
    () =>
      Effect.gen(function* () {
        const readingConfig = yield* Deferred.make<void>();
        const configuration = yield* Deferred.make<ServerConfig>();
        const sent: ThreadPolicyRebindRequest[] = [];
        const input = {
          ...request,
          scope: { ...scope },
          selection: { ...selection, config: { ...selection.config } },
        };
        const current = session(
          {
            rebind: (payload) => {
              sent.push(payload);
              return Effect.succeed(committed);
            },
          },
          Deferred.succeed(readingConfig, undefined).pipe(
            Effect.andThen(Deferred.await(configuration)),
          ),
        );
        const { supervisor } = yield* makeHarness(current);
        const pending = yield* rebindFeatureThreadPolicy(input).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.forkChild,
        );
        yield* Deferred.await(readingConfig);
        input.scope.threadId = "another-thread";
        input.expectedBindingRevision = 4;
        input.selection.config.label = "Edited after send";
        yield* Deferred.succeed(configuration, config);
        expect(yield* Fiber.join(pending)).toEqual({ ok: true, value: committed });
        expect(sent).toEqual([request]);
      }),
  );

  it.effect("requires the protected operation permission for both rebind and recovery", () =>
    Effect.gen(function* () {
      let calls = 0;
      const current = session({
        rebind: () => {
          calls++;
          return Effect.succeed(committed);
        },
        recover: () => {
          calls++;
          return Effect.succeed({ status: "missing", commandId: committed.commandId });
        },
      });
      const { supervisor } = yield* makeHarness(current);
      for (const operation of [
        rebindFeatureThreadPolicy(request),
        recoverFeatureThreadPolicy(request),
      ]) {
        expect(
          yield* operation.pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(RpcPermissionGuard, {
              authorize: () => Effect.fail(scopeRequiredError(AuthOrchestrationOperateScope)),
            }),
          ),
        ).toEqual({ ok: false, code: "forbidden", retryable: false, uncertain: false });
      }
      expect(calls).toBe(0);
    }),
  );

  it.effect(
    "marks an in-flight rebind uncertain when the connection changes without replaying it",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        let calls = 0;
        const current = session({
          rebind: () => {
            calls++;
            return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
          },
        });
        const { activeSession, supervisor } = yield* makeHarness(current);
        const pending = yield* rebindFeatureThreadPolicy(request, {
          expectedSession: current,
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* SubscriptionRef.set(
          activeSession,
          Option.some(
            session({
              rebind: () => {
                calls++;
                return Effect.succeed(committed);
              },
            }),
          ),
        );
        expect(yield* Fiber.join(pending)).toEqual({
          ok: false,
          code: "unavailable",
          retryable: true,
          uncertain: true,
        });
        expect(calls).toBe(1);
      }),
  );

  it.effect("distinguishes a mutation deadline from a recovery deadline", () =>
    Effect.gen(function* () {
      for (const operation of ["rebind", "recover"] as const) {
        const started = yield* Deferred.make<void>();
        const wait = () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
        const current = session({ rebind: wait, recover: wait });
        const { supervisor } = yield* makeHarness(current);
        const pending = yield* (
          operation === "rebind" ? rebindFeatureThreadPolicy : recoverFeatureThreadPolicy
        )(request, { deadlineMs: 100 }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust(100);
        expect(yield* Fiber.join(pending)).toEqual({
          ok: false,
          code: "deadline",
          retryable: true,
          uncertain: operation === "rebind",
        });
      }
    }),
  );

  it.effect(
    "rejects malformed or mismatched receipts instead of claiming the requested mutation committed",
    () =>
      Effect.gen(function* () {
        for (const response of [
          { ...committed, commandId: CommandId.make("another-command") },
          { ...committed, binding: { ...committed.binding, revision: 9 } },
          {
            ...committed,
            binding: { ...committed.binding, config: { label: "Another selection" } },
          },
          { ...committed, sequence: -1 },
        ]) {
          const current = session({
            rebind: () => Effect.succeed(response),
            recover: () => Effect.succeed(response),
          });
          const { supervisor } = yield* makeHarness(current);
          for (const operation of ["rebind", "recover"] as const) {
            expect(
              yield* (
                operation === "rebind" ? rebindFeatureThreadPolicy : recoverFeatureThreadPolicy
              )(request).pipe(
                Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
                Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
              ),
            ).toMatchObject({ ok: false, code: "internal", uncertain: operation === "rebind" });
          }
        }
      }),
  );

  it.effect("preserves typed policy refusals and command conflicts as definite failures", () =>
    Effect.gen(function* () {
      const refusal = new ThreadPolicyRefusal({
        threadId: ThreadId.make(scope.threadId),
        reason: "stale-binding",
        expectedRevision: 1,
        actualRevision: 3,
      });
      for (const error of [
        new ThreadPolicyOperationError({ code: "refused", refusal }),
        new ThreadPolicyOperationError({ code: "command-conflict" }),
      ]) {
        const current = session({ rebind: () => Effect.fail(error) });
        const { supervisor } = yield* makeHarness(current);
        expect(
          yield* rebindFeatureThreadPolicy(request).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          ),
        ).toEqual({
          ok: false,
          code: error.code,
          retryable: false,
          uncertain: false,
          ...(error.refusal === undefined ? {} : { refusal }),
        });
      }
    }),
  );
});
