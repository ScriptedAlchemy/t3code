import {
  defineFeatureService,
  type FeatureServiceDefinition,
  type FeatureServiceError,
  type FeatureServiceToken,
} from "@t3tools/plugin-api/feature-services";
import type * as CodexClient from "effect-codex-app-server/client";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import { duringCall } from "./codexSessionDecisions.ts";

/** Fails with the error's tag. It stops working when the call it was passed to ends. */
type CodexRequest = (method: string, params: unknown) => Effect.Effect<unknown, string>;

const request = Schema.declare((value): value is CodexRequest => typeof value === "function");

/**
 * What a plugin can add to a Codex session. A plugin takes part by providing this service, and
 * declares the same schemas itself, so a changed shape needs a new version.
 */
export const codexSessionService = defineFeatureService({
  id: "codex-session",
  version: "1",
  scope: "environment",
  target: "node",
  input: Schema.Union([
    /** After `initialize` and before the first thread. `homePath` is null for Codex's own default. */
    Schema.Struct({
      operation: Schema.Literal("start"),
      homePath: Schema.NullOr(Schema.String),
      request,
    }),
    /** Skills to list beside Codex's own catalog. */
    Schema.Struct({
      operation: Schema.Literal("skills"),
      cwd: Schema.String,
      catalog: Schema.Unknown,
      request,
    }),
    /** Before each turn. `mcpServers` names the servers T3 Code adds to the thread. */
    Schema.Struct({
      operation: Schema.Literal("turn"),
      cwd: Schema.NullOr(Schema.String),
      disabledSkills: Schema.Array(Schema.String),
      mcpServers: Schema.Array(Schema.String),
      request,
    }),
  ]),
  output: Schema.Struct({
    context: Schema.optionalKey(
      Schema.String.check(
        Schema.isNonEmpty(),
        Schema.makeFilter(
          (text) => Buffer.byteLength(text, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        ),
      ),
    ),
    skills: Schema.optionalKey(
      Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })).check(
        Schema.isMaxLength(32),
      ),
    ),
  }),
  error: Schema.Never,
});

type Input = typeof codexSessionService.input.Type;
type WithoutRequest<I> = I extends unknown ? Omit<I, "request"> : never;
type Reply = typeof codexSessionService.output.Type & { readonly pluginId: string };
/** Written out, because deriving it from `FeatureRuntime` makes the provider types circular. */
interface Runtime {
  readonly environmentServiceProviders: (
    token: FeatureServiceToken,
  ) => ReadonlyArray<{ readonly pluginId: string; readonly localId: string }>;
  readonly invokeEnvironmentService: <I, O, E>(
    pluginId: string,
    localId: string,
    definition: FeatureServiceDefinition<I, O, E>,
    input: I,
  ) => Effect.Effect<O, E | FeatureServiceError>;
}
export interface SessionPlugins {
  readonly call: (
    client: Pick<CodexClient.CodexAppServerClient["Service"], "raw">,
    input: WithoutRequest<Input>,
  ) => Effect.Effect<ReadonlyArray<Reply>>;
  /** The feature runtime starts above the providers, so it binds late. */
  readonly bind: (runtime: Runtime) => Effect.Effect<void>;
}

const CALL_TIMEOUT = "4 seconds";
const RUNTIME_TIMEOUT = "5 seconds";

export class CodexSessionPlugins extends Context.Reference<SessionPlugins>(
  "t3/plugins/CodexSessionPlugins",
  { defaultValue: () => ({ call: () => Effect.succeed([]), bind: () => Effect.void }) },
) {}

export const make = Effect.gen(function* () {
  const bound = yield* Deferred.make<Runtime>();
  const call: SessionPlugins["call"] = Effect.fn("CodexSessionPlugins.call")(
    function* (client, input) {
      // Provider probes run while the server starts. Only a session waits for the plugins.
      const runtime =
        input.operation === "skills" && !(yield* Deferred.isDone(bound))
          ? Option.none<Runtime>()
          : yield* Deferred.await(bound).pipe(Effect.timeoutOption(RUNTIME_TIMEOUT));
      if (Option.isNone(runtime)) return [];
      const { environmentServiceProviders, invokeEnvironmentService } = runtime.value;
      const replies = yield* Effect.forEach(
        environmentServiceProviders(codexSessionService),
        ({ pluginId, localId }) => {
          let open = true;
          return invokeEnvironmentService(pluginId, localId, codexSessionService, {
            ...input,
            request: (method, params) =>
              Effect.suspend(() =>
                duringCall<Effect.Effect<unknown, string>>(
                  open,
                  () =>
                    client.raw.request(method, params).pipe(Effect.mapError((error) => error._tag)),
                  () => Effect.fail("CodexSessionCallEnded"),
                ),
              ),
          }).pipe(
            Effect.timeout(CALL_TIMEOUT),
            Effect.map((output): ReadonlyArray<Reply> => [{ ...output, pluginId }]),
            // A plugin must not stop a Codex session from starting or a turn from running.
            Effect.catch((error) =>
              Effect.logWarning("A plugin did not answer for a Codex session.", {
                pluginId,
                operation: input.operation,
                error: error._tag,
              }).pipe(Effect.as<ReadonlyArray<Reply>>([])),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                open = false;
              }),
            ),
          );
        },
        { concurrency: "unbounded" },
      );
      return replies.flat();
    },
  );
  return {
    call,
    bind: (runtime: Runtime) => Deferred.succeed(bound, runtime).pipe(Effect.asVoid),
  } satisfies SessionPlugins;
});

export const layer = Layer.effect(CodexSessionPlugins, make);

export const bindFeatureRuntime = Effect.fn("CodexSessionPlugins.bindFeatureRuntime")(function* ({
  environmentServiceProviders,
  invokeEnvironmentService,
}: Partial<Runtime>) {
  if (!environmentServiceProviders || !invokeEnvironmentService) return;
  yield* (yield* CodexSessionPlugins).bind({
    environmentServiceProviders,
    invokeEnvironmentService,
  });
});

/** Keyed by plugin, so a plugin cannot replace T3 Code's own context or another plugin's. */
export const codexPluginContext = (replies: ReadonlyArray<Reply>) =>
  Object.fromEntries(
    replies.flatMap(({ pluginId, context }) =>
      context === undefined
        ? []
        : [[`plugin_${pluginId.replace(/[^a-zA-Z0-9]/g, "_")}`, context] as const],
    ),
  );
