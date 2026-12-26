import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import {
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
} from "@t3tools/contracts/plugins";
import {
  ThreadPolicyOperationError,
  ThreadPolicyReadInput,
  ThreadPolicyRebindRequest,
  ThreadPolicyRebindResult,
  ThreadPolicyRecoveryResult,
  ThreadPolicyScope,
  ThreadPolicySelection,
  ThreadPolicyState,
} from "@t3tools/contracts/threadPolicy";
import type {
  FeatureScope,
  FeatureThreadPolicyRebindRequest,
  FeatureThreadPolicyResult,
} from "@t3tools/plugin-api/feature-client";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";
import { currentSession, requestInSession } from "./client.ts";
import type { EnvironmentRpcFailure } from "./client.ts";
import type { RpcSession } from "./session.ts";

class ThreadPolicyClientFailure extends Schema.TaggedError<ThreadPolicyClientFailure>()(
  "ThreadPolicyClientFailure",
  {
    cause: Schema.optionalKey(Schema.Defect()),
    code: Schema.Literals([
      "invalid-scope",
      "invalid-input",
      "unavailable",
      "internal",
      "deadline",
    ]),
  },
) {}

type ThreadPolicyTransportError = EnvironmentRpcFailure<
  | typeof ORCHESTRATION_V2_WS_METHODS.getScopedThreadPolicy
  | typeof ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy
  | typeof ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicy
  | typeof ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval
  | typeof ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicyApproval
>;

type ThreadPolicyTransport<Output> = Effect.Effect<
  Output,
  ThreadPolicyTransportError,
  EnvironmentSupervisor.EnvironmentSupervisor
>;

export interface ThreadPolicyRequestOptions<Input, Output> {
  readonly expectedSession?: RpcSession;
  readonly deadlineMs?: number;
  readonly send?: (session: RpcSession, input: Input) => ThreadPolicyTransport<Output>;
}

const isScope = Schema.is(ThreadPolicyScope);
const isOperationError = Schema.is(ThreadPolicyOperationError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isClientFailure = Schema.is(ThreadPolicyClientFailure);
const sameSelection = Schema.toEquivalence(ThreadPolicySelection);

function captureRequest<Input>(schema: Schema.Codec<Input, unknown>, input: unknown): Input {
  const validated = Schema.decodeSync(schema, { onExcessProperty: "error" })(input);
  const codec = Schema.fromJsonString(schema);
  return Schema.decodeSync(codec)(Schema.encodeSync(codec)(validated));
}

export const executePolicyRequest = Effect.fn("FeatureClient.threadPolicyRequest")(function* <
  Input extends { readonly scope: FeatureScope },
  Output,
>(
  input: unknown,
  inputSchema: Schema.Codec<Input, unknown>,
  outputSchema: Schema.Codec<Output, unknown>,
  options: ThreadPolicyRequestOptions<Input, Output>,
  send: (session: RpcSession, payload: Input) => ThreadPolicyTransport<Output>,
  mutating: boolean,
  validResponse: (response: Output, request: Input) => boolean = () => true,
): Effect.fn.Return<
  FeatureThreadPolicyResult<Output>,
  never,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  let dispatched = false;
  let threadId: string | undefined;
  const failure = (
    code: Exclude<FeatureThreadPolicyResult<never>, { readonly ok: true }>["code"],
    retryable = false,
    uncertain = mutating && dispatched,
  ): FeatureThreadPolicyResult<never> => ({ ok: false, code, retryable, uncertain });
  const deadlineMs = options.deadlineMs ?? PLUGIN_OPERATION_DEFAULT_DEADLINE_MS;
  if (
    !Number.isInteger(deadlineMs) ||
    deadlineMs <= 0 ||
    deadlineMs > PLUGIN_OPERATION_MAX_DEADLINE_MS
  )
    return failure("invalid-input", false, false);
  const operation = Effect.gen(function* () {
    // Snapshot the complete request before waiting for a connection or permission check.
    if (typeof input !== "object" || input === null || !("scope" in input) || !isScope(input.scope))
      return yield* new ThreadPolicyClientFailure({ code: "invalid-scope" });
    const payload = yield* Effect.try({
      try: () => captureRequest(inputSchema, input),
      catch: () => new ThreadPolicyClientFailure({ code: "invalid-input" }),
    });
    threadId = payload.scope.threadId;
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    if (payload.scope.environmentId !== supervisor.target.environmentId)
      return yield* new ThreadPolicyClientFailure({ code: "invalid-scope" });
    const session = yield* currentSession();
    if (options.expectedSession !== undefined && options.expectedSession !== session)
      return yield* new ThreadPolicyClientFailure({ code: "unavailable" });
    const request = Effect.gen(function* () {
      const config = yield* session.initialConfig;
      if (config.environment.environmentId !== payload.scope.environmentId)
        return yield* new ThreadPolicyClientFailure({ code: "invalid-scope" });
      const before = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(before) || before.value !== session)
        return yield* new ThreadPolicyClientFailure({ code: "unavailable" });
      dispatched = true;
      const response = yield* options.send?.(session, payload) ?? send(session, payload);
      const decoded = yield* Schema.decodeEffect(outputSchema)(response).pipe(
        Effect.mapError((cause) => new ThreadPolicyClientFailure({ code: "internal", cause })),
      );
      if (!validResponse(decoded, payload))
        return yield* new ThreadPolicyClientFailure({ code: "internal" });
      const after = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(after) || after.value !== session)
        return yield* new ThreadPolicyClientFailure({ code: "unavailable" });
      return { ok: true as const, value: decoded };
    });
    const replaced = SubscriptionRef.changes(supervisor.session).pipe(
      Stream.filter((value) => Option.isNone(value) || value.value !== session),
      Stream.runHead,
      Effect.andThen(Effect.fail(new ThreadPolicyClientFailure({ code: "unavailable" }))),
    );
    return yield* Effect.raceFirst(request, replaced);
  });
  return yield* operation.pipe(
    Effect.timeoutOrElse({
      duration: deadlineMs,
      orElse: () => Effect.fail(new ThreadPolicyClientFailure({ code: "deadline" })),
    }),
    Effect.catch((error) => {
      if (isAuthorizationError(error)) return Effect.succeed(failure("forbidden", false, false));
      if (isOperationError(error)) {
        if (error.refusal !== undefined && error.refusal.threadId !== threadId)
          return Effect.succeed(failure("internal"));
        const uncertain =
          mutating && dispatched && (error.code === "unavailable" || error.code === "internal");
        return Effect.succeed({
          ok: false as const,
          code: error.code,
          retryable: error.code === "unavailable",
          uncertain,
          ...(error.refusal === undefined ? {} : { refusal: error.refusal }),
        });
      }
      if (isClientFailure(error))
        return Effect.succeed(
          failure(error.code, error.code === "unavailable" || error.code === "deadline"),
        );
      return Effect.succeed(failure("unavailable", true));
    }),
    Effect.catchCause((cause) =>
      Effect.succeed(failure(Cause.hasInterrupts(cause) ? "cancelled" : "internal", false)),
    ),
  );
});

export const matchesThreadPolicyReceipt = (
  result: ThreadPolicyRecoveryResult | ThreadPolicyRebindResult,
  request: ThreadPolicyRebindRequest,
) =>
  result.commandId === request.commandId &&
  (result.status !== "rejected" ||
    result.refusal === undefined ||
    result.refusal.threadId === request.scope.threadId) &&
  (result.status !== "committed" ||
    (result.binding.revision === request.expectedBindingRevision + 1 &&
      sameSelection(result.binding, request.selection)));

export const readFeatureThreadPolicy = Effect.fn("FeatureClient.readThreadPolicy")(
  (
    input: {
      readonly scope: FeatureScope;
      readonly beforeRevision?: number;
      readonly limit?: number;
    },
    options: ThreadPolicyRequestOptions<ThreadPolicyReadInput, ThreadPolicyState> = {},
  ) =>
    executePolicyRequest(
      input,
      ThreadPolicyReadInput,
      ThreadPolicyState,
      options,
      (session, payload) =>
        requestInSession(session, ORCHESTRATION_V2_WS_METHODS.getScopedThreadPolicy, payload),
      false,
    ),
);

export const rebindFeatureThreadPolicy = Effect.fn("FeatureClient.rebindThreadPolicy")(
  (
    input: FeatureThreadPolicyRebindRequest,
    options: ThreadPolicyRequestOptions<ThreadPolicyRebindRequest, ThreadPolicyRebindResult> = {},
  ) =>
    executePolicyRequest(
      input,
      ThreadPolicyRebindRequest,
      ThreadPolicyRebindResult,
      options,
      (session, payload) =>
        requestInSession(session, ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy, payload),
      true,
      matchesThreadPolicyReceipt,
    ),
);

export const recoverFeatureThreadPolicy = Effect.fn("FeatureClient.recoverThreadPolicy")(
  (
    input: FeatureThreadPolicyRebindRequest,
    options: ThreadPolicyRequestOptions<ThreadPolicyRebindRequest, ThreadPolicyRecoveryResult> = {},
  ) =>
    executePolicyRequest(
      input,
      ThreadPolicyRebindRequest,
      ThreadPolicyRecoveryResult,
      options,
      (session, payload) =>
        requestInSession(session, ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicy, payload),
      false,
      matchesThreadPolicyReceipt,
    ),
);

export function createThreadPolicyTransports<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const read = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:commands:thread-policy:read",
    tag: ORCHESTRATION_V2_WS_METHODS.getScopedThreadPolicy,
    execute: Effect.fn("FeatureClient.threadPolicyReadTransport")(function* (
      input: ThreadPolicyReadInput & { readonly expectedSession: RpcSession },
    ) {
      const session = yield* currentSession();
      if (session !== input.expectedSession)
        return yield* new ThreadPolicyOperationError({ code: "unavailable" });
      const { expectedSession: _session, ...payload } = input;
      return yield* requestInSession(
        session,
        ORCHESTRATION_V2_WS_METHODS.getScopedThreadPolicy,
        payload,
      );
    }),
  });
  const rebind = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:commands:thread-policy:rebind",
    tag: ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy,
    execute: Effect.fn("FeatureClient.threadPolicyRebindTransport")(function* (
      input: ThreadPolicyRebindRequest & { readonly expectedSession: RpcSession },
    ) {
      const session = yield* currentSession();
      if (session !== input.expectedSession)
        return yield* new ThreadPolicyOperationError({ code: "unavailable" });
      const { expectedSession: _session, ...payload } = input;
      return yield* requestInSession(
        session,
        ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy,
        payload,
      );
    }),
  });
  const recover = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:commands:thread-policy:recover",
    tag: ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicy,
    execute: Effect.fn("FeatureClient.threadPolicyRecoveryTransport")(function* (
      input: ThreadPolicyRebindRequest & { readonly expectedSession: RpcSession },
    ) {
      const session = yield* currentSession();
      if (session !== input.expectedSession)
        return yield* new ThreadPolicyOperationError({ code: "unavailable" });
      const { expectedSession: _session, ...payload } = input;
      return yield* requestInSession(
        session,
        ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicy,
        payload,
      );
    }),
  });
  const transportError = (error: unknown) =>
    isOperationError(error) || isAuthorizationError(error)
      ? error
      : new ThreadPolicyOperationError({ code: "unavailable" });
  return {
    read: {
      ...read,
      run: (...args: Parameters<typeof read.run>) =>
        read.run(...args).pipe(Effect.mapError(transportError)),
    },
    rebind: {
      ...rebind,
      run: (...args: Parameters<typeof rebind.run>) =>
        rebind.run(...args).pipe(Effect.mapError(transportError)),
    },
    recover: {
      ...recover,
      run: (...args: Parameters<typeof recover.run>) =>
        recover.run(...args).pipe(Effect.mapError(transportError)),
    },
  };
}
