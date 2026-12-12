import {
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
  PluginOperationError,
  PluginOperationInput,
  PluginOperationJson,
  PluginReadScope,
  WS_METHODS,
  type PluginOperationDeclaration,
  type ServerConfig,
} from "@t3tools/contracts";
import type { FeatureOperation, FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import type {
  FeatureAvailability,
  FeatureResult,
  FeatureReadScope,
} from "@t3tools/plugin-api/feature-client";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { currentSession, requestInSession } from "./client.ts";
import type { RpcSession } from "./session.ts";

class FeatureClientFailure extends Schema.TaggedError<FeatureClientFailure>()(
  "FeatureClientFailure",
  {
    cause: Schema.optionalKey(Schema.Defect()),
    code: PluginOperationError.fields.code,
    retryable: Schema.Boolean,
  },
) {}

const isOperationScope = Schema.is(PluginReadScope);
const decodeScope = Schema.decodeEffect(PluginReadScope);
const decodeWireInput = Schema.decodeUnknownEffect(PluginOperationInput);
const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);

type FeatureConfig = Pick<ServerConfig, "environment" | "featurePlugins">;
type FeatureResolution =
  | { readonly available: true; readonly generation: string }
  | Extract<FeatureAvailability, { readonly available: false }>;

export function resolveFeatureOperation(
  config: FeatureConfig | null,
  identity: FeaturePluginIdentity,
  operation: PluginOperationDeclaration,
  scope: FeatureReadScope,
): FeatureResolution {
  if (!isOperationScope(scope) || operation.scope !== ("threadId" in scope ? "thread" : "project"))
    return { available: false, code: "invalid-scope" };
  if (config === null) return { available: false, code: "unavailable" };
  if (config.environment.environmentId !== scope.environmentId) {
    return { available: false, code: "invalid-scope" };
  }
  const candidates =
    config.featurePlugins?.filter((plugin) => plugin.pluginId === identity.pluginId) ?? [];
  if (candidates.length === 0) return { available: false, code: "unavailable" };
  if (candidates.length !== 1) return { available: false, code: "incompatible" };
  const plugin = candidates[0]!;
  if (!plugin.available || !plugin.generation) return { available: false, code: "unavailable" };
  if (
    plugin.releaseId !== identity.releaseId ||
    plugin.hostApiVersion !== identity.hostApiVersion
  ) {
    return { available: false, code: "incompatible" };
  }
  const catalog =
    operation.scope === "project" ? (plugin.projectOperations ?? []) : plugin.operations;
  const operations = catalog.filter((entry) => entry.localId === operation.localId);
  if (
    operations.length !== 1 ||
    operations[0]!.version !== operation.version ||
    operations[0]!.scope !== operation.scope ||
    operations[0]!.access !== operation.access
  )
    return { available: false, code: "incompatible" };
  return { available: true, generation: plugin.generation };
}

interface FeatureOperationRequestOptions {
  readonly scope: FeatureReadScope;
  readonly requestId: string;
  readonly deadlineMs?: number;
  readonly expectedSession?: RpcSession;
  readonly expectedGeneration?: string;
}

export const invokeFeatureOperation = Effect.fn("FeatureClient.invoke")(function* <
  Input,
  Output,
  Error,
>(
  identity: FeaturePluginIdentity,
  operation: FeatureOperation<Input, Output, Error>,
  input: Input,
  options: FeatureOperationRequestOptions,
): Effect.fn.Return<
  FeatureResult<Output, Error>,
  never,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  const deadlineMs = options.deadlineMs ?? PLUGIN_OPERATION_DEFAULT_DEADLINE_MS;
  if (
    !Number.isInteger(deadlineMs) ||
    deadlineMs <= 0 ||
    deadlineMs > PLUGIN_OPERATION_MAX_DEADLINE_MS
  ) {
    return { ok: false, code: "invalid-input", retryable: false };
  }
  const encodeInput = Schema.encodeEffect(operation.input);
  const decodeOutput = Schema.decodeEffect(operation.output);
  const decodeError = Schema.decodeEffect(operation.error);
  const execute = Effect.gen(function* () {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const scope = yield* decodeScope(options.scope).pipe(
      Effect.mapError(
        (cause) => new FeatureClientFailure({ cause, code: "invalid-scope", retryable: false }),
      ),
    );
    if (supervisor.target.environmentId !== scope.environmentId) {
      return yield* new FeatureClientFailure({ code: "invalid-scope", retryable: false });
    }
    const session = yield* currentSession();
    if (options.expectedSession !== undefined && options.expectedSession !== session) {
      return yield* new FeatureClientFailure({ code: "unavailable", retryable: true });
    }
    const request = Effect.gen(function* () {
      const config = yield* session.initialConfig;
      const selected = resolveFeatureOperation(config, identity, operation, scope);
      if (!selected.available) {
        return yield* new FeatureClientFailure({
          code: selected.code,
          retryable: selected.code === "unavailable",
        });
      }
      if (
        options.expectedGeneration !== undefined &&
        options.expectedGeneration !== selected.generation
      ) {
        return yield* new FeatureClientFailure({ code: "incompatible", retryable: false });
      }
      const encoded = yield* encodeInput(input).pipe(
        Effect.mapError(
          (cause) => new FeatureClientFailure({ cause, code: "invalid-input", retryable: false }),
        ),
      );
      const payload = yield* decodeWireInput({
        ...identity,
        generation: selected.generation,
        operationId: operation.localId,
        operationVersion: operation.version,
        requestId: options.requestId,
        scope,
        input: encoded,
        deadlineMs,
      }).pipe(
        Effect.mapError(
          (cause) => new FeatureClientFailure({ cause, code: "invalid-input", retryable: false }),
        ),
      );
      const current = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(current) || current.value !== session) {
        return yield* new FeatureClientFailure({ code: "unavailable", retryable: true });
      }
      const response = yield* requestInSession(session, WS_METHODS.pluginsInvoke, payload);
      if (response.requestId !== options.requestId) {
        return yield* new FeatureClientFailure({ code: "internal", retryable: false });
      }
      const bounded = yield* decodeJson(response.value).pipe(
        Effect.mapError(
          (cause) => new FeatureClientFailure({ cause, code: "internal", retryable: false }),
        ),
      );
      const value = yield* decodeOutput(bounded).pipe(
        Effect.mapError(
          (cause) => new FeatureClientFailure({ cause, code: "internal", retryable: false }),
        ),
      );
      const after = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(after) || after.value !== session) {
        return yield* new FeatureClientFailure({ code: "unavailable", retryable: true });
      }
      return { ok: true as const, value };
    });
    // Replacement cancels the old request; it never replays against another connection.
    const replaced = SubscriptionRef.changes(supervisor.session).pipe(
      Stream.filter((current) => Option.isNone(current) || current.value !== session),
      Stream.runHead,
      Effect.andThen(
        Effect.fail(new FeatureClientFailure({ code: "unavailable", retryable: true })),
      ),
    );
    return yield* Effect.raceFirst(request, replaced);
  });
  return yield* execute.pipe(
    Effect.timeoutOrElse({
      duration: deadlineMs,
      orElse: () => Effect.fail(new FeatureClientFailure({ code: "deadline", retryable: true })),
    }),
    Effect.catchTags({
      FeatureClientFailure: (error) =>
        Effect.succeed({ ok: false as const, code: error.code, retryable: error.retryable }),
      EnvironmentRpcUnavailableError: () =>
        Effect.succeed({ ok: false as const, code: "unavailable" as const, retryable: true }),
      EnvironmentAuthorizationError: () =>
        Effect.succeed({ ok: false as const, code: "forbidden" as const, retryable: false }),
      PluginOperationError: (error) => {
        if (error.requestId !== options.requestId) {
          return Effect.succeed({
            ok: false as const,
            code: "internal" as const,
            retryable: false,
          });
        }
        if (error.code !== "plugin-error") {
          return Effect.succeed({
            ok: false as const,
            code: error.code,
            retryable: error.retryable,
          });
        }
        return decodeJson(error.pluginError).pipe(
          Effect.flatMap(decodeError),
          Effect.map((pluginError) => ({
            ok: false as const,
            code: "plugin-error" as const,
            retryable: error.retryable,
            pluginError,
          })),
          Effect.orElseSucceed(() => ({
            ok: false as const,
            code: "internal" as const,
            retryable: false,
          })),
        );
      },
    }),
    Effect.catchCause((cause) =>
      Effect.succeed({
        ok: false as const,
        code: Cause.hasInterrupts(cause)
          ? ("cancelled" as const)
          : Cause.hasDies(cause)
            ? ("internal" as const)
            : ("unavailable" as const),
        retryable: !Cause.hasInterrupts(cause) && !Cause.hasDies(cause),
      }),
    ),
  );
});
