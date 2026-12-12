import {
  PLUGIN_SUBSCRIPTION_MAX_BYTES,
  type PluginSubscriptionDeclaration,
  PluginSubscriptionError,
  PluginSubscriptionFrame,
  type PluginSubscriptionInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { freezeSnapshot, stableId } from "./DomainPlanner.ts";
import type { PinnedDomainRegistration } from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";

const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Cursor = Schema.Struct({
  format: Schema.Literal(1),
  binding: Schema.String.check(Schema.isPattern(/^feature-[a-f0-9]{64}$/)),
  position: Position,
  revision: Position,
  coreRevision: Position,
});
const decodeCursor = Schema.decodeUnknownEffect(Schema.fromJsonString(Cursor));
const encodeCursor = Schema.encodeSync(Schema.fromJsonString(Cursor));
const decodeFrame = Schema.decodeUnknownEffect(PluginSubscriptionFrame);
const encodeFrame = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const utf8 = new TextEncoder();

export class FeatureSubscriptions extends Context.Service<
  FeatureSubscriptions,
  {
    readonly subscribe: (
      input: PluginSubscriptionInput,
      definition: PluginSubscriptionDeclaration,
      registration: PinnedDomainRegistration,
    ) => Stream.Stream<PluginSubscriptionFrame, PluginSubscriptionError>;
  }
>()("t3/plugins/FeatureSubscriptions") {}

const make = Effect.gen(function* () {
  const store = yield* DomainStore.DomainStore;
  const open = Effect.fn("FeatureSubscriptions.open")(function* (
    input: PluginSubscriptionInput,
    definition: PluginSubscriptionDeclaration,
    registration: PinnedDomainRegistration,
  ) {
    const failure = (code: PluginSubscriptionError["code"]) =>
      new PluginSubscriptionError({ requestId: input.requestId, code, retryable: false });
    const resync = (
      reason: "expired" | "overflow" | "invalid-cursor",
    ): PluginSubscriptionFrame => ({ type: "resync", requestId: input.requestId, reason });
    if (
      !registration.isCurrent() ||
      registration.pluginId !== input.pluginId ||
      registration.domain.declaration.localId !== definition.domainId
    )
      return yield* failure("unavailable");
    const identity: DomainStore.DomainIdentity = {
      pluginId: input.pluginId,
      domainId: definition.domainId,
      scope: input.scope,
    };
    const context = {
      format: 1 as const,
      // Host entity IDs have no length cap. A fixed-size binding keeps every cursor bounded
      // while binding the same complete scope, feed and state-codec identity across restarts.
      binding: stableId(
        "subscription",
        identity.pluginId,
        identity.domainId,
        identity.scope.environmentId,
        identity.scope.projectId,
        identity.scope.threadId,
        definition.localId,
        definition.version,
        String(registration.domain.declaration.stateVersion),
      ),
    };
    let previous: DomainStore.DomainFeedPosition | undefined;
    if (input.cursor !== undefined) {
      const decoded = yield* Effect.result(decodeCursor(input.cursor));
      if (Result.isFailure(decoded)) return Stream.succeed(resync("invalid-cursor"));
      const cursor = decoded.success;
      if (cursor.binding !== context.binding) return Stream.succeed(resync("invalid-cursor"));
      previous = cursor;
    }
    // Register before the snapshot so a commit during capture cannot miss its wakeup.
    const changed = yield* store.watchChanges(identity);
    const decodeState = Schema.decodeEffect(registration.domain.state);
    const eventDecoders = new Map(
      registration.domain.events.map((event) => [
        `${event.localId}\0${event.version}`,
        Schema.decodeEffect(event.payload),
      ]),
    );
    let first = true;
    // Capture is per batch; opening the subscription already supplies its diagnostic span.
    const next = Effect.fnUntraced(function* () {
      const initial = first;
      first = false;
      if (!initial) yield* changed;
      if (!registration.isCurrent()) return yield* failure("unavailable");
      const read = yield* store.prepare(identity, registration.domain, registration.isCurrent).pipe(
        Effect.andThen(store.readFeed(identity, registration.domain, previous)),
        Effect.mapError((error) =>
          failure(
            error.reason === "incompatible"
              ? "incompatible"
              : error.reason === "invalid-scope"
                ? "invalid-scope"
                : "internal",
          ),
        ),
      );
      if (!registration.isCurrent()) return yield* failure("unavailable");
      if (read.resync !== undefined) return resync(read.resync);
      if (
        !initial &&
        previous !== undefined &&
        read.position === previous.position &&
        read.snapshot.revision === previous.revision &&
        read.coreRevision === previous.coreRevision
      )
        return undefined;
      yield* decodeState(read.snapshot.state).pipe(Effect.mapError(() => failure("incompatible")));
      for (const observation of read.events) {
        const decode = eventDecoders.get(
          `${observation.event.localId}\0${observation.event.version}`,
        );
        if (decode === undefined) return yield* failure("incompatible");
        yield* decode(observation.event.payload).pipe(
          Effect.mapError(() => failure("incompatible")),
        );
      }
      const position = {
        position: read.position,
        revision: read.snapshot.revision,
        coreRevision: read.coreRevision,
      };
      const frame = {
        type: initial
          ? input.cursor === undefined
            ? ("snapshot" as const)
            : ("resume" as const)
          : ("update" as const),
        requestId: input.requestId,
        cursor: encodeCursor({ ...context, ...position }),
        snapshot: freezeSnapshot(read.snapshot),
        events: read.events,
      };
      const encoded = yield* encodeFrame(frame).pipe(Effect.mapError(() => failure("internal")));
      if (utf8.encode(encoded).byteLength > PLUGIN_SUBSCRIPTION_MAX_BYTES) {
        if (read.events.length > 0) return resync("overflow");
        // Only the snapshot is left, so replay cannot help. The plugin can still shrink its
        // domain through commands, which need no subscription, and then resubscribe.
        return yield* new PluginSubscriptionError({
          requestId: input.requestId,
          code: "oversized",
          retryable: true,
        });
      }
      const validated = yield* decodeFrame(frame).pipe(Effect.mapError(() => failure("internal")));
      previous = position;
      return validated;
    });
    return Stream.fromEffectRepeat(next()).pipe(
      Stream.filter((frame): frame is PluginSubscriptionFrame => frame !== undefined),
      Stream.takeUntil((frame) => frame.type === "resync"),
    );
  });
  return FeatureSubscriptions.of({
    subscribe: (input, definition, registration) =>
      Stream.unwrap(open(input, definition, registration)),
  });
});
export const layer = Layer.effect(FeatureSubscriptions, make);
