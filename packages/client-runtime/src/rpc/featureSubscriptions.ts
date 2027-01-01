import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PluginOperationScope,
  PluginProjectCollectionWatchFrame,
  PluginProjectCollectionWatchInput,
  PluginReadScope,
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
  FeatureReadScope,
  FeatureProjectCollectionUpdate,
  FeatureProjectCollectionWatchOptions,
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

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  isAuthorizationFailure,
  subscribeDynamicWithInput,
  type EnvironmentRpcInput,
  type EnvironmentRpcStreamValue,
} from "./client.ts";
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
const isReadScope = Schema.is(PluginReadScope);
const decodeCollectionScope = Schema.decodeUnknownEffect(PluginReadScope);
const decodeInput = Schema.decodeUnknownEffect(PluginSubscriptionInput);
const decodeCollectionInput = Schema.decodeUnknownEffect(PluginProjectCollectionWatchInput);
const decodeCollectionFrame = Schema.decodeUnknownEffect(PluginProjectCollectionWatchFrame);
const decodeFrame = Schema.decodeUnknownEffect(PluginSubscriptionFrame);
const isSubscriptionError = Schema.is(PluginSubscriptionError);

type Resolution =
  | { readonly available: true; readonly generation: string; readonly stateVersion: number }
  | Extract<FeatureAvailability, { readonly available: false }>;

const resolvePlugin = (
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
  identity: FeaturePluginIdentity,
  scope: FeatureReadScope,
) => {
  if (config === null) return { available: false, code: "unavailable" } as const;
  if (config.environment.environmentId !== scope.environmentId)
    return { available: false, code: "invalid-scope" } as const;
  const [plugin, duplicatePlugin] =
    config.featurePlugins?.filter((entry) => entry.pluginId === identity.pluginId) ?? [];
  if (plugin === undefined) return { available: false, code: "unavailable" } as const;
  if (duplicatePlugin !== undefined) return { available: false, code: "incompatible" } as const;
  if (!plugin.available || !plugin.generation)
    return { available: false, code: "unavailable" } as const;
  if (plugin.releaseId !== identity.releaseId || plugin.hostApiVersion !== identity.hostApiVersion)
    return { available: false, code: "incompatible" } as const;
  return { available: true, plugin, generation: plugin.generation } as const;
};

export function resolveFeatureSubscription(
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
  identity: FeaturePluginIdentity,
  subscription: Pick<FeatureSubscription<unknown>, "localId" | "version" | "domainId">,
  scope: FeatureScope,
): Resolution {
  if (!isScope(scope)) return { available: false, code: "invalid-scope" };
  const selected = resolvePlugin(config, identity, scope);
  if (!selected.available) return selected;
  const { plugin, generation } = selected;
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
  return { available: true, generation, stateVersion: domain.stateVersion };
}

export function resolveProjectCollectionWatch(
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
  identity: FeaturePluginIdentity,
  collectionId: string,
  scope: FeatureReadScope,
): Availability<{ readonly generation: string }> {
  if (!isReadScope(scope)) return { available: false, code: "invalid-scope" };
  const selected = resolvePlugin(config, identity, scope);
  if (!selected.available) return selected;
  return selected.plugin.projectStorageWatch?.includes(collectionId)
    ? { available: true, generation: selected.generation }
    : { available: false, code: "incompatible" };
}

type Availability<Selection> =
  | ({ readonly available: true } & Selection)
  | Extract<FeatureAvailability, { readonly available: false }>;
type FeedTag = typeof WS_METHODS.pluginsSubscribe | typeof WS_METHODS.pluginsWatchProjectCollection;
type Resync = Extract<PluginSubscriptionFrame, { readonly type: "resync" }>;
type Position = {
  readonly revision?: number;
  readonly eventCursor?: number;
};
type Applied<Update> = Position & { readonly update: Update };
type Config = Pick<ServerConfig, "environment" | "featurePlugins">;
type RequestIdentity = {
  readonly requestId: string;
  readonly cursor?: string;
  readonly generation: string;
};
type Attempt<Input, Selection> = {
  readonly session: RpcSession;
  readonly input: Input;
  readonly selected: Selection;
  readonly scope: Scope.Closeable;
  readonly signal: AbortSignal;
  readonly cancelled: Deferred.Deferred<void>;
  opened: boolean;
};

const failure = (code: FeatureSubscriptionFailure["code"], retryable = false) =>
  new FeatureSubscriptionFailure({ code, retryable });

const watchFeatureFeed = Effect.fn("FeatureClient.watch")(function* <
  Tag extends FeedTag,
  Scoped extends PluginReadScope,
  Selection extends { readonly generation: string },
  Frame extends PluginSubscriptionFrame | PluginProjectCollectionWatchFrame,
  Update,
>(
  tag: Tag,
  options: {
    readonly createRequestId: () => string;
    readonly cursor?: string;
    readonly onUpdate: (
      update: Update | Resync,
      context: { readonly signal: AbortSignal },
    ) => void | Promise<void>;
    /** The cursor to resume from, called only once the current attempt applied a frame. */
    readonly onAcknowledged?: (cursor: string | undefined) => void;
  },
  protocol: {
    readonly scope: Effect.Effect<Scoped, Schema.SchemaError>;
    readonly resolve: (config: Config | null, scope: Scoped) => Availability<Selection>;
    readonly input: (
      request: RequestIdentity,
      scope: Scoped,
    ) => Effect.Effect<EnvironmentRpcInput<Tag>, Schema.SchemaError>;
    readonly decode: (
      raw: EnvironmentRpcStreamValue<Tag>,
    ) => Effect.Effect<Frame, Schema.SchemaError>;
    readonly apply: (
      frame: Exclude<Frame, Resync>,
      input: EnvironmentRpcInput<Tag>,
      selected: Selection,
      previous: Position | undefined,
    ) => Effect.Effect<Applied<Update>, FeatureSubscriptionFailure>;
  },
): Effect.fn.Return<FeatureSubscriptionResult, never, EnvironmentSupervisor.EnvironmentSupervisor> {
  type CurrentAttempt = Attempt<EnvironmentRpcInput<Tag>, Selection>;
  const execute = Effect.scoped(
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const lifetime = yield* Effect.scope;
      const scope = yield* protocol.scope.pipe(Effect.mapError(() => failure("invalid-scope")));
      if (scope.environmentId !== supervisor.target.environmentId)
        return yield* failure("invalid-scope");
      const stopped = yield* Deferred.make<never, FeatureSubscriptionFailure>();
      const resubscribe = yield* Queue.bounded<void>(1);
      let cursor = options.cursor;
      let previous: Position | undefined;
      let active: CurrentAttempt | undefined;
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
      const current = (attempt: CurrentAttempt) =>
        SubscriptionRef.get(supervisor.session).pipe(
          Effect.map(
            (session) =>
              active === attempt &&
              !attempt.signal.aborted &&
              Option.isSome(session) &&
              session.value === attempt.session,
          ),
        );
      const apply = (attempt: CurrentAttempt, update: Update | Resync) =>
        Effect.raceFirst(
          Effect.tryPromise({
            try: () => Promise.resolve(options.onUpdate(update, { signal: attempt.signal })),
            catch: () => failure("internal"),
          }),
          Deferred.await(attempt.cancelled),
        );
      const stream = subscribeDynamicWithInput(
        tag,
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
          const selected = protocol.resolve(Option.getOrNull(config), scope);
          if (!selected.available) {
            yield* Deferred.fail(stopped, failure(selected.code, selected.code === "unavailable"));
            return yield* Effect.never;
          }
          const decoded = yield* Effect.option(
            protocol.input(
              {
                generation: selected.generation,
                requestId: options.createRequestId(),
                ...(cursor === undefined ? {} : { cursor }),
              },
              scope,
            ),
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
            selected,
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
        Stream.mapError(() => failure("internal")),
        Stream.runForEach(
          Effect.fn("FeatureClient.applySubscription")(function* ([input, raw]) {
            const attempt = active;
            if (attempt === undefined || attempt.input !== input || !(yield* current(attempt)))
              return;
            const frame = yield* protocol
              .decode(raw)
              .pipe(Effect.mapError(() => failure("internal")));
            if (frame.requestId !== input.requestId) return yield* failure("internal");
            if (frame.type === "resync") {
              if (input.cursor === undefined && !attempt.opened) return yield* failure("internal");
              yield* apply(attempt, frame as Resync);
              if (!(yield* current(attempt))) return;
              cursor = undefined;
              previous = undefined;
              options.onAcknowledged?.(undefined);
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
            const applied = yield* protocol.apply(
              frame as Exclude<Frame, Resync>,
              input,
              attempt.selected,
              previous,
            );
            if (!(yield* current(attempt))) return;
            yield* apply(attempt, applied.update);
            if (!(yield* current(attempt))) return;
            cursor = frame.cursor;
            options.onAcknowledged?.(cursor);
            previous = {
              ...(applied.revision === undefined ? {} : { revision: applied.revision }),
              ...(applied.eventCursor === undefined ? {} : { eventCursor: applied.eventCursor }),
            };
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

interface WatchOptions<State> {
  readonly scope: FeatureScope;
  readonly cursor?: string;
  readonly createRequestId: () => string;
  readonly onAcknowledged?: (cursor: string | undefined) => void;
  readonly onUpdate: (
    update: FeatureSubscriptionUpdate<State>,
    context: { readonly signal: AbortSignal },
  ) => void | Promise<void>;
}

export const watchFeatureSubscription = <State>(
  identity: FeaturePluginIdentity,
  subscription: FeatureSubscription<State>,
  options: WatchOptions<State>,
) => {
  const decodeState = Schema.decodeUnknownEffect(subscription.state);
  return watchFeatureFeed<
    typeof WS_METHODS.pluginsSubscribe,
    PluginOperationScope,
    { readonly generation: string; readonly stateVersion: number },
    PluginSubscriptionFrame,
    Exclude<FeatureSubscriptionUpdate<State>, Resync>
  >(WS_METHODS.pluginsSubscribe, options, {
    scope: decodeScope(options.scope),
    resolve: (config, scope) => resolveFeatureSubscription(config, identity, subscription, scope),
    input: (request, scope) =>
      decodeInput({
        ...request,
        pluginId: identity.pluginId,
        releaseId: identity.releaseId,
        subscriptionId: subscription.localId,
        subscriptionVersion: subscription.version,
        scope,
      }),
    decode: decodeFrame,
    apply: Effect.fnUntraced(function* (frame, input, selected, previous) {
      const sameScope = (value: FeatureScope) =>
        value.environmentId === input.scope.environmentId &&
        value.projectId === input.scope.projectId &&
        value.threadId === input.scope.threadId;
      if (
        frame.snapshot.pluginId !== identity.pluginId ||
        frame.snapshot.domainId !== subscription.domainId ||
        !sameScope(frame.snapshot.scope)
      )
        return yield* failure("invalid-scope");
      if (frame.snapshot.stateVersion !== selected.stateVersion)
        return yield* failure("incompatible");
      const revision = frame.snapshot.revision;
      if (previous?.revision !== undefined && revision < previous.revision)
        return yield* failure("internal");
      let eventCursor = previous?.eventCursor;
      for (const event of frame.events) {
        if (
          event.pluginId !== identity.pluginId ||
          event.domainId !== subscription.domainId ||
          !sameScope(event.scope)
        )
          return yield* failure("invalid-scope");
        if ((eventCursor !== undefined && event.cursor <= eventCursor) || event.revision > revision)
          return yield* failure("internal");
        eventCursor = event.cursor;
      }
      const state = yield* decodeState(frame.snapshot.state).pipe(
        Effect.mapError(() => failure("internal")),
      );
      return {
        update: { ...frame, snapshot: { ...frame.snapshot, state } },
        revision,
        ...(eventCursor === undefined ? {} : { eventCursor }),
      };
    }),
  });
};

export const watchProjectCollection = (
  identity: FeaturePluginIdentity,
  collectionId: string,
  options: FeatureProjectCollectionWatchOptions & {
    readonly createRequestId: () => string;
    readonly onAcknowledged?: (cursor: string | undefined) => void;
  },
) =>
  watchFeatureFeed<
    typeof WS_METHODS.pluginsWatchProjectCollection,
    PluginReadScope,
    { readonly generation: string },
    PluginProjectCollectionWatchFrame,
    Exclude<FeatureProjectCollectionUpdate, Resync>
  >(WS_METHODS.pluginsWatchProjectCollection, options, {
    scope: decodeCollectionScope(options.scope),
    resolve: (config, scope) =>
      resolveProjectCollectionWatch(config, identity, collectionId, scope),
    input: (request, scope) =>
      decodeCollectionInput({
        ...request,
        pluginId: identity.pluginId,
        releaseId: identity.releaseId,
        collectionId,
        scope,
      }),
    decode: decodeCollectionFrame,
    apply: Effect.fnUntraced(function* (frame, _input, _selected, previous) {
      const { type, revision } = frame;
      if (
        previous?.revision !== undefined &&
        (revision < previous.revision || (type === "update" && revision === previous.revision))
      )
        return yield* failure("internal");
      return { update: frame, revision };
    }),
  });

const unavailable: FeatureSubscriptionResult = { ok: false, code: "unavailable", retryable: true };

/**
 * Runs a watch on the environment's current connection. Changing a saved connection replaces its
 * supervisor and the old one never opens another session, so the watch moves to the new one and
 * resumes from the last frame the caller applied. Removing the environment ends it as unavailable.
 */
export const followEnvironmentWatch = Effect.fn("FeatureClient.followEnvironmentWatch")(function* <
  Options extends {
    readonly cursor?: string;
    readonly onAcknowledged?: (cursor: string | undefined) => void;
    readonly onUpdate: (
      update: never,
      context: { readonly signal: AbortSignal },
    ) => void | Promise<void>;
  },
>(
  environmentId: EnvironmentId,
  options: Options,
  watch: (
    options: Options,
  ) => Effect.Effect<FeatureSubscriptionResult, never, EnvironmentSupervisor.EnvironmentSupervisor>,
) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  if (Exit.isFailure(yield* Effect.exit(registry.state(environmentId)))) return unavailable;
  // Only the attempt that owns a frame acknowledges it. A callback that finishes after its attempt
  // was cancelled, or after the watch moved on, never moves the resume point.
  let cursor = options.cursor;
  const onAcknowledged = (next: string | undefined) => {
    cursor = next;
  };
  const result = yield* registry
    .followStream(
      environmentId,
      Stream.fromEffect(
        Effect.suspend(() => {
          const { cursor: _initial, ...rest } = options;
          return watch({
            ...rest,
            ...(cursor === undefined ? {} : { cursor }),
            onAcknowledged,
          } as unknown as Options);
        }),
      ),
      { onRemoved: Stream.succeed(unavailable) },
    )
    .pipe(Stream.runHead);
  return Option.getOrElse(result, () => unavailable);
});
