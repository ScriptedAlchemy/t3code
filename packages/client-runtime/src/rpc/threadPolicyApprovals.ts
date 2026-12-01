import {
  ORCHESTRATION_V2_WS_METHODS,
  ThreadPolicyApproval,
  ThreadPolicyApprovalListInput,
  ThreadPolicyApprovalRecoveryResult,
  ThreadPolicyApprovalRespondRequest,
  ThreadPolicyApprovalRespondResult,
  ThreadPolicyOperationError,
  ThreadPolicyScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import type { FeatureThreadPolicyResult } from "@t3tools/plugin-api/feature-client";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createAtomCommandScheduler, createEnvironmentRpcCommand } from "../state/runtime.ts";
import { requestInSession } from "./client.ts";
import { executePolicyRequest, type ThreadPolicyRequestOptions } from "./threadPolicies.ts";

const sameScope = Schema.toEquivalence(ThreadPolicyScope);
const sameRequest = Schema.toEquivalence(ThreadPolicyApprovalRespondRequest);
const matchesResponse = (
  result: ThreadPolicyApprovalRespondResult,
  request: ThreadPolicyApprovalRespondRequest,
) =>
  result.commandId === request.commandId &&
  result.approval.id === request.proposalId &&
  result.approval.digest === request.digest &&
  sameScope(result.approval.scope, request.scope) &&
  result.approval.status !== "pending";

export const listThreadPolicyApprovals = Effect.fn("ThreadPolicyApprovalClient.list")(
  (
    input: ThreadPolicyApprovalListInput,
    options: ThreadPolicyRequestOptions<
      ThreadPolicyApprovalListInput,
      ReadonlyArray<ThreadPolicyApproval>
    > = {},
  ) =>
    executePolicyRequest(
      input,
      ThreadPolicyApprovalListInput,
      Schema.Array(ThreadPolicyApproval),
      options,
      (session, payload) =>
        requestInSession(session, ORCHESTRATION_V2_WS_METHODS.listThreadPolicyApprovals, payload),
      false,
      (approvals, request) =>
        approvals.every((approval) => sameScope(approval.scope, request.scope)),
    ),
);

export const respondThreadPolicyApproval = Effect.fn("ThreadPolicyApprovalClient.respond")(
  (
    input: ThreadPolicyApprovalRespondRequest,
    options: ThreadPolicyRequestOptions<
      ThreadPolicyApprovalRespondRequest,
      ThreadPolicyApprovalRespondResult
    > = {},
  ) =>
    executePolicyRequest(
      input,
      ThreadPolicyApprovalRespondRequest,
      ThreadPolicyApprovalRespondResult,
      options,
      (session, payload) =>
        requestInSession(session, ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval, payload),
      true,
      matchesResponse,
    ),
);

export const recoverThreadPolicyApproval = Effect.fn("ThreadPolicyApprovalClient.recover")(
  (
    input: ThreadPolicyApprovalRespondRequest,
    options: ThreadPolicyRequestOptions<
      ThreadPolicyApprovalRespondRequest,
      ThreadPolicyApprovalRecoveryResult
    > = {},
  ) =>
    executePolicyRequest(
      input,
      ThreadPolicyApprovalRespondRequest,
      ThreadPolicyApprovalRecoveryResult,
      options,
      (session, payload) =>
        requestInSession(session, ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicyApproval, payload),
      false,
      (result, request) =>
        result.commandId === request.commandId &&
        (result.status === "missing" || matchesResponse(result, request)),
    ),
);

export type ThreadPolicyApprovalClientState =
  | {
      readonly phase: "responding" | "checking" | "uncertain" | "missing" | "failed";
      readonly request: ThreadPolicyApprovalRespondRequest;
      readonly code?: string;
    }
  | {
      readonly phase: "resolved";
      readonly request: ThreadPolicyApprovalRespondRequest;
      readonly result: ThreadPolicyApprovalRespondResult;
    };

const proposalKey = (input: Pick<ThreadPolicyApprovalRespondRequest, "scope" | "proposalId">) =>
  JSON.stringify([
    input.scope.environmentId,
    input.scope.projectId,
    input.scope.threadId,
    input.proposalId,
  ]);

const operationFailure = (
  result: Exclude<FeatureThreadPolicyResult<never>, { readonly ok: true }>,
) =>
  new ThreadPolicyOperationError({
    code: result.code === "deadline" || result.code === "cancelled" ? "unavailable" : result.code,
    ...(result.refusal === undefined ? {} : { refusal: result.refusal }),
  });

export function createThreadPolicyApprovalCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // An uncertain command must retain its identity when its timeline row unmounts.
  const states = Atom.family((_key: string) =>
    Atom.make<ThreadPolicyApprovalClientState | null>(null).pipe(Atom.keepAlive),
  );
  const stateAtom = (input: Pick<ThreadPolicyApprovalRespondRequest, "scope" | "proposalId">) =>
    states(proposalKey(input));
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: (target: { readonly input: ThreadPolicyApprovalRespondRequest }) =>
      proposalKey(target.input),
  };
  const list = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:thread-policy-approval:list",
    tag: ORCHESTRATION_V2_WS_METHODS.listThreadPolicyApprovals,
    execute: Effect.fn("ThreadPolicyApprovalClient.listCommand")(function* (
      input: ThreadPolicyApprovalListInput,
      _registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
    ) {
      if (input.scope.environmentId !== environmentId)
        return yield* new ThreadPolicyOperationError({ code: "invalid-scope" });
      const result = yield* listThreadPolicyApprovals(input);
      return result.ok ? result.value : yield* operationFailure(result);
    }),
  });
  const respond = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:thread-policy-approval:respond",
    tag: ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval,
    scheduler,
    concurrency,
    execute: Effect.fn("ThreadPolicyApprovalClient.respondCommand")(function* (
      input: ThreadPolicyApprovalRespondRequest,
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
    ) {
      if (input.scope.environmentId !== environmentId)
        return yield* new ThreadPolicyOperationError({ code: "invalid-scope" });
      const request = { ...input, scope: { ...input.scope } };
      const atom = stateAtom(request);
      const previous = registry.get(atom);
      if (previous !== null && previous.phase !== "failed") {
        if (!sameRequest(previous.request, request))
          return yield* new ThreadPolicyOperationError({ code: "command-conflict" });
        if (previous.phase === "resolved") return previous.result;
        if (previous.phase !== "missing")
          return yield* new ThreadPolicyOperationError({ code: "command-conflict" });
      }
      registry.set(atom, { phase: "responding", request });
      const result = yield* respondThreadPolicyApproval(request);
      if (result.ok) {
        registry.set(atom, { phase: "resolved", request, result: result.value });
        return result.value;
      }
      registry.set(atom, {
        // A retry can fail before dispatch while the original uncertain attempt is still running.
        phase: result.uncertain || previous?.phase === "missing" ? "uncertain" : "failed",
        request,
        code: result.code,
      });
      return yield* operationFailure(result);
    }),
  });
  const recover = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:thread-policy-approval:recover",
    tag: ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicyApproval,
    scheduler,
    concurrency,
    execute: Effect.fn("ThreadPolicyApprovalClient.recoverCommand")(function* (
      input: ThreadPolicyApprovalRespondRequest,
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
    ) {
      if (input.scope.environmentId !== environmentId)
        return yield* new ThreadPolicyOperationError({ code: "invalid-scope" });
      const request = { ...input, scope: { ...input.scope } };
      const atom = stateAtom(request);
      const previous = registry.get(atom);
      if (previous !== null && !sameRequest(previous.request, request))
        return yield* new ThreadPolicyOperationError({ code: "command-conflict" });
      registry.set(atom, { phase: "checking", request });
      const result = yield* recoverThreadPolicyApproval(request);
      if (result.ok && result.value.status === "committed") {
        registry.set(atom, { phase: "resolved", request, result: result.value });
      } else {
        registry.set(atom, {
          phase: result.ok ? "missing" : "uncertain",
          request,
          ...(result.ok ? {} : { code: result.code }),
        });
      }
      return result.ok ? result.value : yield* operationFailure(result);
    }),
  });
  return { list, respond, recover, stateAtom };
}
