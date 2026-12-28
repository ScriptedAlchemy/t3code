import {
  PLUGIN_SUBSCRIPTION_MAX_BYTES,
  type PluginProjectCollectionWatchFrame,
  type PluginProjectCollectionWatchInput,
  type PluginSubscriptionDeclaration,
  PluginSubscriptionError,
  PluginSubscriptionFrame,
  type PluginSubscriptionInput,
} from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { freezeSnapshot, stableId } from "./DomainPlanner.ts";
import type { PinnedDomainRegistration } from "./DomainRegistry.ts";
import type * as DomainStore from "./DomainStore.ts";
import type { ProjectStorageBinding } from "./FeatureProjectStorageStore.ts";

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

type ResyncReason = Extract<PluginSubscriptionFrame, { readonly type: "resync" }>["reason"];

const open = Effect.fn("FeatureSubscriptions.open")(function* (
  store: DomainStore.DomainStore["Service"],
  input: PluginSubscriptionInput,
  definition: PluginSubscriptionDeclaration,
  registration: PinnedDomainRegistration,
) {
  const failure = (code: PluginSubscriptionError["code"], retryable = false) =>
    new PluginSubscriptionError({ requestId: input.requestId, code, retryable });
  const resync = (reason: ResyncReason): PluginSubscriptionFrame => ({
    type: "resync",
    requestId: input.requestId,
    reason,
  });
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
  // Host IDs have no length cap. A fixed-size binding keeps every cursor bounded while tying it
  // to the complete scope, feed and state version across restarts and new activations.
  const binding = stableId(
    "subscription",
    identity.pluginId,
    identity.domainId,
    identity.scope.environmentId,
    identity.scope.projectId,
    identity.scope.threadId,
    definition.localId,
    definition.version,
    String(registration.domain.declaration.stateVersion),
  );
  let previous: DomainStore.DomainFeedPosition | undefined;
  if (input.cursor !== undefined) {
    const decoded = yield* Effect.result(decodeCursor(input.cursor));
    if (Result.isFailure(decoded) || decoded.success.binding !== binding)
      return Stream.succeed(resync("invalid-cursor"));
    previous = decoded.success;
  }
  // Register before the first read so a commit during capture still wakes this observer.
  const changed = yield* store.watchChanges(identity);
  yield* store
    .prepare(identity, registration.domain, registration.isCurrent)
    .pipe(
      Effect.mapError((error) => failure(error.reason === "stale" ? "unavailable" : "internal")),
    );
  const decodeState = Schema.decodeEffect(registration.domain.state);
  const eventDecoders = new Map(
    registration.domain.events.map((event) => [
      `${event.localId}\0${event.version}`,
      Schema.decodeEffect(event.payload),
    ]),
  );
  let first = true;
  const next = Effect.fnUntraced(function* () {
    const initial = first;
    first = false;
    if (!initial) yield* changed;
    if (!registration.isCurrent()) return yield* failure("unavailable");
    const read = yield* store
      .readFeed(identity, registration.domain, previous)
      .pipe(
        Effect.mapError((error) =>
          failure(
            error.reason === "incompatible" || error.reason === "invalid-scope"
              ? error.reason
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
      yield* decode(observation.event.payload).pipe(Effect.mapError(() => failure("incompatible")));
    }
    const position = {
      position: read.position,
      revision: read.snapshot.revision,
      coreRevision: read.coreRevision,
    };
    const frame = {
      type: initial ? (input.cursor === undefined ? "snapshot" : "resume") : "update",
      requestId: input.requestId,
      cursor: encodeCursor({ format: 1, binding, ...position }),
      snapshot: freezeSnapshot(read.snapshot),
      events: read.events,
    } as const;
    const encoded = yield* encodeFrame(frame).pipe(Effect.mapError(() => failure("internal")));
    if (utf8.encode(encoded).byteLength > PLUGIN_SUBSCRIPTION_MAX_BYTES) {
      if (read.events.length > 0) return resync("overflow");
      // Only the snapshot is left, so replay cannot help. Commands need no subscription, so the
      // plugin can still shrink its domain and resubscribe.
      return yield* failure("oversized", true);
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

/**
 * Streams one domain aggregate as a bounded snapshot plus the committed events since the client's
 * cursor. Wakeups coalesce, so a slow consumer receives one catch-up frame instead of a backlog;
 * a catch-up past the event or byte budget ends with `resync` and the client starts over.
 */
export const subscribeFeatureDomain = (
  store: DomainStore.DomainStore["Service"],
  input: PluginSubscriptionInput,
  definition: PluginSubscriptionDeclaration,
  registration: PinnedDomainRegistration,
): Stream.Stream<PluginSubscriptionFrame, PluginSubscriptionError> =>
  Stream.unwrap(open(store, input, definition, registration));

const CollectionCursor = Schema.Struct({
  binding: Cursor.fields.binding,
  revision: Position,
});
const decodeCollectionCursor = Schema.decodeUnknownOption(Schema.fromJsonString(CollectionCursor));
const encodeCollectionCursor = Schema.encodeSync(Schema.fromJsonString(CollectionCursor));

export const subscribeProjectCollection = (
  storage: ProjectStorageBinding,
  input: PluginProjectCollectionWatchInput,
  authorize: () => Effect.Effect<void, PluginSubscriptionError>,
): Stream.Stream<PluginProjectCollectionWatchFrame, PluginSubscriptionError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { requestId, scope, collectionId } = input;
      // A new activation forces a snapshot, including after a restart or database restore.
      const binding = stableId(
        "project-collection-watch",
        input.pluginId,
        input.releaseId,
        input.generation,
        scope.environmentId,
        scope.projectId,
        scope.threadId ?? "",
        collectionId,
      );
      const resync = (reason: "expired" | "invalid-cursor") =>
        ({ type: "resync", requestId, reason }) as const;
      let previous: number | undefined;
      if (input.cursor !== undefined) {
        const cursor = decodeCollectionCursor(input.cursor);
        if (cursor._tag === "None" || cursor.value.binding !== binding)
          return Stream.succeed(resync("invalid-cursor"));
        previous = cursor.value.revision;
      }
      const mapError = (error: { readonly reason: string }) =>
        new PluginSubscriptionError({
          requestId,
          code:
            error.reason === "incompatible" || error.reason === "undeclared"
              ? "incompatible"
              : "internal",
          retryable: false,
        });
      // Subscribe before reading committed metadata so a racing commit cannot be missed.
      const watch = yield* storage
        .watchRevision(scope.projectId, collectionId)
        .pipe(Effect.mapError(mapError));
      let first = true;
      const next = Effect.gen(function* () {
        if (!first) yield* watch.changed;
        yield* authorize();
        const revision = yield* watch.read.pipe(Effect.mapError(mapError));
        yield* authorize();
        if (previous !== undefined && revision < previous) return resync("expired");
        if (!first && revision === previous) return undefined;
        const type = first ? (input.cursor === undefined ? "snapshot" : "resume") : "update";
        first = false;
        previous = revision;
        return {
          type,
          requestId,
          cursor: encodeCollectionCursor({ binding, revision }),
          revision,
        } as const;
      });
      return Stream.fromEffectRepeat(next).pipe(
        Stream.filter((frame) => frame !== undefined),
        Stream.takeUntil((frame) => frame.type === "resync"),
      );
    }),
  );
