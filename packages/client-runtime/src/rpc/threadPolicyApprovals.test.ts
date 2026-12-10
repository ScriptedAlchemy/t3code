import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  ThreadPolicyOperationError,
  type AuthSessionState,
  type ThreadPolicyApprovalRespondRequest,
  type ThreadPolicyApprovalRespondResult,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard, scopeRequiredError } from "./client.ts";
import {
  makePolicyClientHarness,
  pendingPolicyApproval,
  policyApprovalResponseRequest as request,
  policyClientConfig,
  policyClientSession,
} from "./testkit/threadPolicyClient.ts";
import {
  createThreadPolicyApprovalCommands,
  listThreadPolicyApprovals,
  recoverThreadPolicyApproval,
  respondThreadPolicyApproval,
} from "./threadPolicyApprovals.ts";

vi.mock("../state/session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

const committed: ThreadPolicyApprovalRespondResult = {
  commandId: request.commandId,
  sequence: 17,
  approval: {
    ...pendingPolicyApproval,
    status: "declined",
    resolvedAt: "2026-12-01T10:05:00.000Z",
    resultSequence: 17,
  },
};

describe("host thread policy approvals", () => {
  it.effect("lists, declines, and recovers a proposal without a loaded plugin", () =>
    Effect.gen(function* () {
      const responses: ThreadPolicyApprovalRespondRequest[] = [];
      const recoveries: ThreadPolicyApprovalRespondRequest[] = [];
      const current = policyClientSession({
        [ORCHESTRATION_V2_WS_METHODS.listThreadPolicyApprovals]: () =>
          Effect.succeed([pendingPolicyApproval]),
        [ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval]: (input) => {
          responses.push(input);
          return Effect.succeed(committed);
        },
        [ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicyApproval]: (input) => {
          recoveries.push(input);
          return Effect.succeed({ status: "committed", ...committed });
        },
      });
      const { supervisor } = yield* makePolicyClientHarness(current);
      yield* Effect.gen(function* () {
        expect(yield* listThreadPolicyApprovals({ scope: request.scope })).toEqual({
          ok: true,
          value: [pendingPolicyApproval],
        });
        expect(yield* respondThreadPolicyApproval(request)).toEqual({ ok: true, value: committed });
        expect(yield* recoverThreadPolicyApproval(request)).toEqual({
          ok: true,
          value: { status: "committed", ...committed },
        });
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
      );
      expect(responses).toEqual([request]);
      expect(recoveries).toEqual([request]);
    }),
  );

  it.effect("refuses another environment and revoked permission before sending a response", () =>
    Effect.gen(function* () {
      let sends = 0;
      const current = policyClientSession({
        [ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval]: () => {
          sends++;
          return Effect.succeed(committed);
        },
      });
      const { supervisor } = yield* makePolicyClientHarness(current);
      const other = {
        ...request,
        scope: { ...request.scope, environmentId: EnvironmentId.make("b") },
      };
      expect(
        yield* respondThreadPolicyApproval(other).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        ),
      ).toMatchObject({ ok: false, code: "invalid-scope", uncertain: false });
      expect(
        yield* respondThreadPolicyApproval(request).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, {
            authorize: () => Effect.fail(scopeRequiredError(AuthOrchestrationOperateScope)),
          }),
        ),
      ).toMatchObject({ ok: false, code: "forbidden", uncertain: false });
      expect(sends).toBe(0);
    }),
  );

  it.effect(
    "keeps a disconnected response uncertain and recovers the same request without resending",
    () =>
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const responses: ThreadPolicyApprovalRespondRequest[] = [];
        const recoveries: ThreadPolicyApprovalRespondRequest[] = [];
        const first = policyClientSession({
          [ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval]: (input) => {
            responses.push(input);
            return Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never));
          },
        });
        const second = policyClientSession({
          [ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval]: (input) => {
            responses.push(input);
            return Effect.succeed(committed);
          },
          [ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicyApproval]: (input) => {
            recoveries.push(input);
            return Effect.succeed({ status: "committed", ...committed });
          },
        });
        const { activeSession, supervisor } = yield* makePolicyClientHarness(first);
        yield* Effect.gen(function* () {
          const pending = yield* respondThreadPolicyApproval(request).pipe(Effect.forkChild);
          yield* Deferred.await(sent);
          yield* SubscriptionRef.set(activeSession, Option.some(second));
          expect(yield* Fiber.join(pending)).toMatchObject({
            ok: false,
            code: "unavailable",
            uncertain: true,
          });
          expect(yield* recoverThreadPolicyApproval(request)).toEqual({
            ok: true,
            value: { status: "committed", ...committed },
          });
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        );
        expect(responses).toEqual([request]);
        expect(recoveries).toEqual([request]);
      }),
  );

  it.effect(
    "retains an uncertain choice and retries its exact identity only after missing recovery",
    () =>
      Effect.gen(function* () {
        const responses: ThreadPolicyApprovalRespondRequest[] = [];
        const recoveries: ThreadPolicyApprovalRespondRequest[] = [];
        const current = policyClientSession({
          [ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval]: (input) => {
            responses.push(input);
            return responses.length === 1
              ? Effect.fail(new ThreadPolicyOperationError({ code: "unavailable" }))
              : Effect.succeed(committed);
          },
          [ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicyApproval]: (input) => {
            recoveries.push(input);
            return recoveries.length === 1
              ? Effect.fail(new ThreadPolicyOperationError({ code: "unavailable" }))
              : Effect.succeed({ status: "missing", commandId: input.commandId });
          },
        });
        const { activeSession, supervisor } = yield* makePolicyClientHarness(current);
        const run: EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry, { run } as EnvironmentRegistry["Service"]),
        );
        const commands = createThreadPolicyApprovalCommands(runtime);
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const environmentId = request.scope.environmentId;
        registry.mount(sessions(environmentId));
        registry.set(
          sessions(environmentId),
          AsyncResult.success({
            authenticated: true,
            auth: policyClientConfig.auth,
            scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          }),
        );
        const target = { environmentId, input: request };
        const changed = {
          environmentId,
          input: {
            ...request,
            commandId: CommandId.make("replacement"),
            decision: "approve" as const,
          },
        };

        expect(yield* commands.respond.run(registry, target).pipe(Effect.flip)).toMatchObject({
          code: "unavailable",
        });
        expect(registry.get(commands.stateAtom(request))).toMatchObject({
          phase: "uncertain",
          request,
        });
        expect(yield* commands.recover.run(registry, target).pipe(Effect.flip)).toMatchObject({
          code: "unavailable",
        });
        expect(registry.get(commands.stateAtom(request))).toMatchObject({
          phase: "uncertain",
          request,
        });
        expect(yield* commands.respond.run(registry, target).pipe(Effect.flip)).toMatchObject({
          code: "command-conflict",
        });
        expect(yield* commands.respond.run(registry, changed).pipe(Effect.flip)).toMatchObject({
          code: "command-conflict",
        });
        expect(yield* commands.recover.run(registry, target)).toEqual({
          status: "missing",
          commandId: request.commandId,
        });
        expect(registry.get(commands.stateAtom(request))).toMatchObject({
          phase: "missing",
          request,
        });
        expect(responses).toEqual([request]);
        yield* SubscriptionRef.set(activeSession, Option.none());
        expect(yield* commands.respond.run(registry, target).pipe(Effect.flip)).toMatchObject({
          code: "unavailable",
        });
        expect(registry.get(commands.stateAtom(request))).toMatchObject({
          phase: "uncertain",
          request,
        });
        expect(yield* commands.respond.run(registry, changed).pipe(Effect.flip)).toMatchObject({
          code: "command-conflict",
        });
        yield* SubscriptionRef.set(activeSession, Option.some(current));
        expect(yield* commands.recover.run(registry, target)).toEqual({
          status: "missing",
          commandId: request.commandId,
        });
        expect(yield* commands.respond.run(registry, target)).toEqual(committed);
        expect(yield* commands.respond.run(registry, target)).toEqual(committed);
        expect(yield* commands.recover.run(registry, target)).toEqual({
          status: "committed",
          ...committed,
        });
        expect(responses).toEqual([request, request]);
        expect(recoveries).toEqual([request, request, request]);
        expect(registry.get(commands.stateAtom(request))).toMatchObject({
          phase: "resolved",
          request,
        });
      }),
  );

  it.effect(
    "captures the original scope and choice while connection configuration is pending",
    () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const configured = yield* Deferred.make<typeof policyClientConfig>();
        const responses: ThreadPolicyApprovalRespondRequest[] = [];
        const mutable = { ...request, scope: { ...request.scope } };
        const current = policyClientSession(
          {
            [ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval]: (input) => {
              responses.push(input);
              return Effect.succeed(committed);
            },
          },
          Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(configured))),
        );
        const { supervisor } = yield* makePolicyClientHarness(current);
        yield* Effect.gen(function* () {
          const pending = yield* respondThreadPolicyApproval(mutable).pipe(Effect.forkChild);
          yield* Deferred.await(reading);
          mutable.scope.threadId = ThreadId.make("another-thread");
          mutable.decision = "approve";
          yield* Deferred.succeed(configured, policyClientConfig);
          expect(yield* Fiber.join(pending)).toEqual({ ok: true, value: committed });
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        );
        expect(responses).toEqual([request]);
      }),
  );

  it.effect(
    "rejects mismatched receipts and leaves a missing recovery distinct from approval",
    () =>
      Effect.gen(function* () {
        for (const invalid of [
          { ...committed, commandId: CommandId.make("another-command") },
          { ...committed, approval: { ...committed.approval, digest: "another-digest" } },
          { ...committed, approval: pendingPolicyApproval },
          {
            ...committed,
            approval: {
              ...committed.approval,
              scope: { ...request.scope, threadId: ThreadId.make("b") },
            },
          },
        ]) {
          const current = policyClientSession({
            [ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval]: () =>
              Effect.succeed(invalid),
            [ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicyApproval]: () =>
              Effect.succeed({ status: "missing", commandId: request.commandId }),
          });
          const { supervisor } = yield* makePolicyClientHarness(current);
          yield* Effect.gen(function* () {
            expect(yield* respondThreadPolicyApproval(request)).toMatchObject({
              ok: false,
              code: "internal",
              uncertain: true,
            });
            expect(yield* recoverThreadPolicyApproval(request)).toEqual({
              ok: true,
              value: { status: "missing", commandId: request.commandId },
            });
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          );
        }
      }),
  );
});
