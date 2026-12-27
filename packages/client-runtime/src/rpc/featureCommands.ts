import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
  PluginCommandError,
  PluginCommandInput,
  type PluginCommandResult,
  PluginOperationJson,
} from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import type {
  FeatureAvailability,
  FeatureCommandResult,
  FeatureInvocationScope,
} from "@t3tools/plugin-api/feature-client";
import type { FeatureDomainCommandDefinition } from "@t3tools/plugin-api/feature-domain";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Atom from "effect/reactivity/Atom";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";
import { currentSession, requestInSession } from "./client.ts";
import type { EnvironmentRpcFailure } from "./client.ts";
import type { RpcSession } from "./session.ts";

class FeatureCommandClientFailure extends Schema.TaggedError<
  FeatureCommandClientFailure,
  { readonly brand: unique symbol }
>()("FeatureCommandClientFailure", {
  code: PluginCommandError.fields.code,
  retryable: Schema.Boolean,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const isScope = Schema.is(PluginCommandInput.fields.scope);
const decodeScope = Schema.decodeEffect(PluginCommandInput.fields.scope);
const decodeRequest = Schema.decodeUnknownEffect(PluginCommandInput);
const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);
const isCommandError = Schema.is(PluginCommandError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

type Resolution =
  | { readonly available: true; readonly generation: string }
  | Extract<FeatureAvailability, { readonly available: false }>;

export function resolveFeatureCommand(
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
  identity: FeaturePluginIdentity,
  domainId: string,
  command: {
    readonly localId: string;
    readonly version: string;
    readonly scope?: "project" | "environment";
  },
  scope: FeatureInvocationScope,
): Resolution {
  if (!isScope(scope) || (scope.type ?? "thread") !== (command.scope ?? "thread"))
    return { available: false, code: "invalid-scope" };
  if (config === null) return { available: false, code: "unavailable" };
  if (config.environment.environmentId !== scope.environmentId)
    return { available: false, code: "invalid-scope" };
  const plugins =
    config.featurePlugins?.filter((entry) => entry.pluginId === identity.pluginId) ?? [];
  if (plugins.length === 0) return { available: false, code: "unavailable" };
  if (plugins.length !== 1) return { available: false, code: "incompatible" };
  const plugin = plugins[0]!;
  if (!plugin.available || !plugin.generation) return { available: false, code: "unavailable" };
  if (plugin.releaseId !== identity.releaseId || plugin.hostApiVersion !== identity.hostApiVersion)
    return { available: false, code: "incompatible" };
  const domains = plugin.domains?.filter((entry) => entry.localId === domainId) ?? [];
  if (domains.length !== 1) return { available: false, code: "incompatible" };
  const commands = domains[0]!.commands.filter((entry) => entry.localId === command.localId);
  if (commands.length !== 1 || commands[0]!.version !== command.version)
    return { available: false, code: "incompatible" };
  return { available: true, generation: plugin.generation };
}

interface RequestOptions {
  readonly scope: FeatureInvocationScope;
  readonly commandId: string;
  readonly requestId: string;
  readonly expectedRevision?: number;
  readonly confirmed?: true | undefined;
  readonly deadlineMs?: number;
  readonly expectedSession?: RpcSession;
  /** Null permits only lookup of an existing receipt from a missing release. */
  readonly expectedGeneration?: string | null;
  readonly send?: (
    session: RpcSession,
    input: PluginCommandInput,
  ) => Effect.Effect<PluginCommandResult, EnvironmentRpcFailure<typeof WS_METHODS.pluginsCommand>>;
}

export function createFeatureCommandTransport<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const transport = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:commands:feature",
    tag: WS_METHODS.pluginsCommand,
    execute: Effect.fn("FeatureClient.commandTransport")(function* (
      input: PluginCommandInput & { readonly expectedSession: RpcSession },
    ) {
      const session = yield* currentSession();
      if (session !== input.expectedSession) {
        return yield* new PluginCommandError({
          requestId: input.requestId,
          commandId: input.commandId,
          code: "unavailable",
          retryable: true,
        });
      }
      const { expectedSession: _session, ...payload } = input;
      return yield* requestInSession(session, WS_METHODS.pluginsCommand, payload);
    }),
  });
  return {
    ...transport,
    run: Effect.fn("FeatureClient.commandDispatch")(function* (
      ...args: Parameters<typeof transport.run>
    ) {
      return yield* transport.run(...args).pipe(
        Effect.mapError((error) => {
          if (isCommandError(error) || isAuthorizationError(error)) return error;
          return new PluginCommandError({
            requestId: args[1].input.requestId,
            commandId: args[1].input.commandId,
            code: "unavailable",
            retryable: true,
          });
        }),
      );
    }),
  };
}

export const executeFeatureCommand = Effect.fn("FeatureClient.command")(function* <
  Input,
  Output,
  Error,
>(
  identity: FeaturePluginIdentity,
  domainId: string,
  command: FeatureDomainCommandDefinition<Input, Output, Error>,
  input: Input,
  options: RequestOptions,
): Effect.fn.Return<
  FeatureCommandResult<Output, Error>,
  never,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  let dispatched = false;
  const failure = (code: PluginCommandError["code"], retryable = false, uncertain = false) => ({
    ok: false as const,
    commandId: options.commandId,
    code,
    retryable,
    uncertain,
  });
  const deadlineMs = options.deadlineMs ?? PLUGIN_OPERATION_DEFAULT_DEADLINE_MS;
  if (
    !Number.isInteger(deadlineMs) ||
    deadlineMs <= 0 ||
    deadlineMs > PLUGIN_OPERATION_MAX_DEADLINE_MS
  )
    return failure("invalid-input");
  const encodeInput = Schema.encodeEffect(command.input);
  const decodeOutput = Schema.decodeUnknownEffect(command.output);
  const decodeError = Schema.decodeUnknownEffect(command.error);
  const execute = Effect.gen(function* () {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const scope = yield* decodeScope(options.scope).pipe(
      Effect.mapError(
        (cause) =>
          new FeatureCommandClientFailure({ code: "invalid-scope", retryable: false, cause }),
      ),
    );
    if (scope.environmentId !== supervisor.target.environmentId)
      return yield* new FeatureCommandClientFailure({ code: "invalid-scope", retryable: false });
    const session = yield* currentSession();
    if (options.expectedSession !== undefined && options.expectedSession !== session)
      return yield* new FeatureCommandClientFailure({ code: "unavailable", retryable: true });
    const request = Effect.gen(function* () {
      const encoded = yield* encodeInput(input).pipe(
        Effect.mapError(
          (cause) =>
            new FeatureCommandClientFailure({ code: "invalid-input", retryable: false, cause }),
        ),
      );
      const snapshot = yield* Stream.runHead(session.subscribeServerConfig());
      if (Option.isNone(snapshot) || snapshot.value.type !== "snapshot")
        return yield* new FeatureCommandClientFailure({ code: "unavailable", retryable: true });
      const selected = resolveFeatureCommand(
        snapshot.value.config,
        identity,
        domainId,
        command,
        scope,
      );
      if (!selected.available && selected.code === "invalid-scope")
        return yield* new FeatureCommandClientFailure({ code: "invalid-scope", retryable: false });
      if (
        selected.available &&
        options.expectedGeneration != null &&
        options.expectedGeneration !== selected.generation
      )
        return yield* new FeatureCommandClientFailure({ code: "incompatible", retryable: false });
      // A stored receipt is recoverable with absent code. New commands still need a current server registration.
      const payload = yield* decodeRequest({
        pluginId: identity.pluginId,
        releaseId: identity.releaseId,
        generation:
          selected.available && options.expectedGeneration !== null ? selected.generation : null,
        domainId,
        commandName: command.localId,
        commandVersion: command.version,
        requestId: options.requestId,
        commandId: options.commandId,
        scope,
        input: encoded,
        ...(options.confirmed && { confirmed: options.confirmed }),
        deadlineMs,
        ...(options.expectedRevision === undefined
          ? {}
          : { expectedRevision: options.expectedRevision }),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new FeatureCommandClientFailure({ code: "invalid-input", retryable: false, cause }),
        ),
      );
      const current = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(current) || current.value !== session)
        return yield* new FeatureCommandClientFailure({ code: "unavailable", retryable: true });
      dispatched = true;
      const response = yield* (
        options.send?.(session, payload) ??
        requestInSession(session, WS_METHODS.pluginsCommand, payload)
      );
      if (response.requestId !== options.requestId || response.commandId !== options.commandId)
        return yield* new FeatureCommandClientFailure({ code: "internal", retryable: false });
      const value = yield* decodeJson(response.value).pipe(
        Effect.flatMap(decodeOutput),
        Effect.mapError(
          (cause) => new FeatureCommandClientFailure({ code: "internal", retryable: false, cause }),
        ),
      );
      const after = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(after) || after.value !== session)
        return yield* new FeatureCommandClientFailure({ code: "unavailable", retryable: true });
      return {
        ok: true as const,
        commandId: options.commandId,
        value,
        revision: response.revision,
        replayed: response.replayed,
      };
    });
    const replaced = SubscriptionRef.changes(supervisor.session).pipe(
      Stream.filter((value) => Option.isNone(value) || value.value !== session),
      Stream.runHead,
      Effect.andThen(
        Effect.fail(new FeatureCommandClientFailure({ code: "unavailable", retryable: true })),
      ),
    );
    return yield* Effect.raceAllFirst([session.closed, request, replaced]);
  });
  return yield* execute.pipe(
    Effect.timeoutOrElse({
      duration: deadlineMs,
      orElse: () =>
        Effect.fail(new FeatureCommandClientFailure({ code: "deadline", retryable: true })),
    }),
    Effect.catchTags({
      FeatureCommandClientFailure: (error) =>
        Effect.succeed(failure(error.code, error.retryable, dispatched)),
      EnvironmentRpcUnavailableError: () =>
        Effect.succeed(failure("unavailable", true, dispatched)),
      EnvironmentAuthorizationError: () => Effect.succeed(failure("forbidden")),
      PluginCommandError: (error) => {
        if (error.requestId !== options.requestId || error.commandId !== options.commandId)
          return Effect.succeed(failure("internal", false, dispatched));
        if (error.code !== "plugin-error" && error.code !== "refused")
          return Effect.succeed(
            failure(
              error.code,
              error.retryable,
              dispatched &&
                (error.code === "deadline" ||
                  error.code === "cancelled" ||
                  error.code === "internal" ||
                  error.code === "unavailable"),
            ),
          );
        return decodeJson(error.pluginError).pipe(
          Effect.flatMap(decodeError),
          Effect.map((pluginError) => ({ ...failure(error.code, error.retryable), pluginError })),
          Effect.orElseSucceed(() => failure("internal", false, dispatched)),
        );
      },
    }),
    Effect.catchCause((cause) =>
      Effect.succeed(
        failure(
          Cause.hasInterrupts(cause)
            ? "cancelled"
            : Cause.hasDies(cause)
              ? "internal"
              : "unavailable",
          !Cause.hasDies(cause),
          dispatched,
        ),
      ),
    ),
  );
});
