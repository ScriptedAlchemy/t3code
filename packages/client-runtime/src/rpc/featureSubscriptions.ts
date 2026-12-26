import {
  PluginOperationScope,
  PluginSubscriptionError,
  PluginSubscriptionFrame,
  PluginSubscriptionInput,
} from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import type {
  FeatureAvailability,
  FeatureScope,
  FeatureSubscriptionResult,
} from "@t3tools/plugin-api/feature-client";
import type {
  FeatureSubscription,
  FeatureSubscriptionUpdate,
} from "@t3tools/plugin-api/feature-subscription";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { isAuthorizationFailure, subscribeDynamicWithInput } from "./client.ts";
import type { RpcSession } from "./session.ts";

class FeatureSubscriptionFailure extends Schema.TaggedError<
  FeatureSubscriptionFailure,
  { readonly brand: unique symbol }
>()("FeatureSubscriptionFailure", {
  code: PluginSubscriptionError.fields.code,
  retryable: Schema.Boolean,
}) {}

const isScope = Schema.is(PluginOperationScope);
const decodeScope = Schema.decodeUnknownEffect(PluginOperationScope);
const decodeInput = Schema.decodeUnknownEffect(PluginSubscriptionInput);
const decodeFrame = Schema.decodeUnknownEffect(PluginSubscriptionFrame);
const isSubscriptionError = Schema.is(PluginSubscriptionError);

type Resolution =
  | { readonly available: true; readonly generation: string; readonly stateVersion: number }
  | Extract<FeatureAvailability, { readonly available: false }>;

export function resolveFeatureSubscription(
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
  identity: FeaturePluginIdentity,
  subscription: Pick<FeatureSubscription<unknown>, "localId" | "version" | "domainId">,
  scope: FeatureScope,
): Resolution {
  if (!isScope(scope)) return { available: false, code: "invalid-scope" };
  if (config === null) return { available: false, code: "unavailable" };
  if (config.environment.environmentId !== scope.environmentId)
    return { available: false, code: "invalid-scope" };
  const [plugin, duplicatePlugin] =
    config.featurePlugins?.filter((entry) => entry.pluginId === identity.pluginId) ?? [];
  if (plugin === undefined) return { available: false, code: "unavailable" };
  if (duplicatePlugin !== undefined) return { available: false, code: "incompatible" };
  if (!plugin.available || !plugin.generation) return { available: false, code: "unavailable" };
  if (plugin.releaseId !== identity.releaseId || plugin.hostApiVersion !== identity.hostApiVersion)
    return { available: false, code: "incompatible" };
  const [match, duplicateMatch] =
    plugin.subscriptions?.filter((entry) => entry.localId === subscription.localId) ?? [];
  const [domain, duplicateDomain] =
    plugin.domains?.filter((entry) => entry.localId === subscription.domainId) ?? [];
  if (
    match === undefined ||
    duplicateMatch !== undefined ||
    match.version !== subscription.version ||
    match.domainId !== subscription.domainId ||
    domain === undefined ||
    duplicateDomain !== undefined
  )
    return { available: false, code: "incompatible" };
  return { available: true, generation: plugin.generation, stateVersion: domain.stateVersion };
}

interface WatchOptions<State> {
  readonly scope: FeatureScope;
  readonly cursor?: string;
  readonly createRequestId: () => string;
  readonly onUpdate: (
    update: FeatureSubscriptionUpdate<State>,
    context: { readonly signal: AbortSignal },
  ) => void | Promise<void>;
}

interface Attempt {
  readonly session: RpcSession;
  readonly input: PluginSubscriptionInput;
  readonly stateVersion: number;
  readonly scope: Scope.Closeable;
  readonly signal: AbortSignal;
  readonly cancelled: Deferred.Deferred<void>;
  opened: boolean;
}

export const watchFeatureSubscription = Effect.fn("FeatureClient.watch")(function* <State>(
  identity: FeaturePluginIdentity,
  subscription: FeatureSubscription<State>,
  options: WatchOptions<State>,
): Effect.fn.Return<FeatureSubscriptionResult, never, EnvironmentSupervisor.EnvironmentSupervisor> {
  const failure = (code: FeatureSubscriptionFailure["code"], retryable = false) =>
    new FeatureSubscriptionFailure({ code, retryable });
  const execute = Effect.scoped(
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const lifetime = yield* Effect.scope;
      const scope = yield* decodeScope(options.scope).pipe(
        Effect.mapError(() => failure("invalid-scope")),
      );
      if (scope.environmentId !== supervisor.target.environmentId)
        return yield* failure("invalid-scope");
      const stopped = yield* Deferred.make<never, FeatureSubscriptionFailure>();
      const resubscribe = yield* Queue.bounded<void>(1);
      const decodeState = Schema.decodeUnknownEffect(subscription.state);
      let cursor = options.cursor;
      let revision: number | undefined;
      let eventCursor: number | undefined;
      let active: Attempt | undefined;
      const cancel = Effect.fn("FeatureClient.cancelSubscriptionAttempt")(function* () {
        const attempt = active;
        if (attempt !== undefined) {
          yield* Scope.close(attempt.scope, Exit.void);
          yield* Deferred.succeed(attempt.cancelled, undefined);
        }
      });
      yield* Effect.addFinalizer(() => cancel());
      yield* SubscriptionRef.changes(supervisor.session).pipe(
        Stream.runForEach((current) =>
          active !== undefined && (Option.isNone(current) || current.value !== active.session)
            ? cancel()
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      const current = (attempt: Attempt) =>
        SubscriptionRef.get(supervisor.session).pipe(
          Effect.map(
            (session) =>
              active === attempt &&
              !attempt.signal.aborted &&
              Option.isSome(session) &&
              session.value === attempt.session,
          ),
        );
      const apply = (attempt: Attempt, update: FeatureSubscriptionUpdate<State>) =>
        Effect.raceFirst(
          Effect.tryPromise({
            try: () => Promise.resolve(options.onUpdate(update, { signal: attempt.signal })),
            catch: () => failure("internal"),
          }),
          Deferred.await(attempt.cancelled),
        );
      const sameScope = (value: FeatureScope) =>
        value.environmentId === scope.environmentId &&
        value.projectId === scope.projectId &&
        value.threadId === scope.threadId;
      const stream = subscribeDynamicWithInput(
        WS_METHODS.pluginsSubscribe,
        Effect.fn("FeatureClient.prepareSubscription")(function* (session) {
          yield* cancel();
          // The shared session replays its current config, so a plugin that started late is found.
          const latest = yield* Stream.runHead(session.subscribeServerConfig()).pipe(
            Effect.option,
            Effect.map(Option.flatten),
          );
          const config =
            Option.isSome(latest) && latest.value.type === "snapshot"
              ? Option.some(latest.value.config)
              : yield* Effect.option(session.initialConfig);
          const selected = resolveFeatureSubscription(
            Option.getOrNull(config),
            identity,
            subscription,
            scope,
          );
          if (!selected.available) {
            yield* Deferred.fail(stopped, failure(selected.code, selected.code === "unavailable"));
            return yield* Effect.never;
          }
          const decoded = yield* Effect.option(
            decodeInput({
              pluginId: identity.pluginId,
              releaseId: identity.releaseId,
              generation: selected.generation,
              subscriptionId: subscription.localId,
              subscriptionVersion: subscription.version,
              requestId: options.createRequestId(),
              scope,
              ...(cursor === undefined ? {} : { cursor }),
            }),
          );
          if (Option.isNone(decoded)) {
            yield* Deferred.fail(stopped, failure("invalid-input"));
            return yield* Effect.never;
          }
          const input = decoded.value;
          const attemptScope = yield* Scope.fork(lifetime);
          active = {
            session,
            input,
            stateVersion: selected.stateVersion,
            scope: attemptScope,
            signal: yield* Effect.abortSignal.pipe(Scope.provide(attemptScope)),
            cancelled: yield* Deferred.make<void>(),
            opened: false,
          };
          return input;
        }),
        {
          resubscribe: Stream.fromQueue(resubscribe),
          onDefect: (cause) =>
            Cause.hasDies(cause)
              ? Deferred.fail(stopped, failure("internal")).pipe(Effect.asVoid)
              : Effect.void,
          onExpectedFailure: (cause) => {
            const error = cause.reasons.find(
              (reason) => reason._tag === "Fail" && isSubscriptionError(reason.error),
            );
            const response =
              error?._tag === "Fail" && isSubscriptionError(error.error) ? error.error : undefined;
            return Deferred.fail(
              stopped,
              isAuthorizationFailure(cause)
                ? failure("forbidden")
                : response !== undefined && response.requestId === active?.input.requestId
                  ? failure(response.code, response.retryable)
                  : failure("internal"),
            ).pipe(Effect.asVoid);
          },
        },
      ).pipe(
        Stream.runForEach(
          Effect.fn("FeatureClient.applySubscription")(function* ([input, raw]) {
            const attempt = active;
            if (attempt === undefined || attempt.input !== input || !(yield* current(attempt)))
              return;
            const frame = yield* decodeFrame(raw).pipe(Effect.mapError(() => failure("internal")));
            if (frame.requestId !== input.requestId) return yield* failure("internal");
            if (frame.type === "resync") {
              if (input.cursor === undefined && !attempt.opened) return yield* failure("internal");
              yield* apply(attempt, frame);
              if (!(yield* current(attempt))) return;
              cursor = undefined;
              revision = undefined;
              eventCursor = undefined;
              yield* cancel();
              active = undefined;
              yield* Queue.offer(resubscribe, undefined);
              return;
            }
            if (
              (!attempt.opened &&
                frame.type !== (input.cursor === undefined ? "snapshot" : "resume")) ||
              (attempt.opened && frame.type !== "update")
            )
              return yield* failure("internal");
            if (
              frame.snapshot.pluginId !== identity.pluginId ||
              frame.snapshot.domainId !== subscription.domainId ||
              !sameScope(frame.snapshot.scope)
            )
              return yield* failure("invalid-scope");
            if (frame.snapshot.stateVersion !== attempt.stateVersion)
              return yield* failure("incompatible");
            if (revision !== undefined && frame.snapshot.revision < revision)
              return yield* failure("internal");
            let nextEventCursor = eventCursor;
            for (const event of frame.events) {
              if (
                event.pluginId !== identity.pluginId ||
                event.domainId !== subscription.domainId ||
                !sameScope(event.scope)
              )
                return yield* failure("invalid-scope");
              if (
                (nextEventCursor !== undefined && event.cursor <= nextEventCursor) ||
                event.revision > frame.snapshot.revision
              )
                return yield* failure("internal");
              nextEventCursor = event.cursor;
            }
            const state = yield* decodeState(frame.snapshot.state).pipe(
              Effect.mapError(() => failure("internal")),
            );
            if (!(yield* current(attempt))) return;
            yield* apply(attempt, { ...frame, snapshot: { ...frame.snapshot, state } });
            if (!(yield* current(attempt))) return;
            cursor = frame.cursor;
            revision = frame.snapshot.revision;
            eventCursor = nextEventCursor;
            attempt.opened = true;
          }),
        ),
      );
      yield* Effect.raceFirst(stream, Deferred.await(stopped));
    }),
  );
  return yield* execute.pipe(
    Effect.as({ ok: true as const, value: undefined }),
    Effect.catchTags({
      FeatureSubscriptionFailure: (error) =>
        Effect.succeed({ ok: false as const, code: error.code, retryable: error.retryable }),
    }),
    Effect.catchCause((cause) =>
      Effect.succeed({
        ok: false as const,
        code: Cause.hasInterrupts(cause) ? ("cancelled" as const) : ("internal" as const),
        retryable: false,
      }),
    ),
  );
});
