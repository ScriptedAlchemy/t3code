import {
  AuthNativeInputScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import {
  PluginPreviewClickInput,
  PluginPreviewError,
  PluginPreviewHandle,
  PluginPreviewReadiness,
  PluginPreviewSessionInput,
  PluginPreviewTarget,
  type PluginPreviewObservation,
  type PluginPreviewSession,
  type PluginPreviewSnapshot,
} from "@t3tools/contracts/pluginPreview";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import {
  FeaturePreviewCapture,
  FeaturePreviews as PublicFeaturePreviews,
  type FeaturePreviewImplementation,
} from "@t3tools/plugin-api/feature-preview";
import type { FeatureNativeInputContinuation } from "@t3tools/plugin-api/feature-release";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as NativeInputAccess from "./NativeInputAccess.ts";
import { carriesRequest, isPersonsMessage, isPersonsSteer } from "./nativeInputRequestDecisions.ts";
import { validPreviewImage } from "./previewImage.ts";

export interface NativeInputRequest {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /** What opened it, unless the user's message started the run. It serves only plugins that declare this. */
  readonly continues?: FeatureNativeInputContinuation;
  readonly selectionScope: object;
  readonly cancelled: Deferred.Deferred<void>;
}
export interface NativeInputCaller {
  readonly request: NativeInputRequest;
  readonly sessionId: string;
  readonly isCurrent: Effect.Effect<boolean>;
}
interface Principal {
  readonly nativeInputSessionId?: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly authorizeInput?: Effect.Effect<void, PluginPreviewError>;
}
interface Registration {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly generation: string;
  readonly implementation: FeaturePreviewImplementation;
  readonly isCurrent: () => boolean;
  /**
   * The preview a release names in `nativeInput`, on every preview of that plugin. Its sessions
   * need the Mac's saved access and a user's request. Undefined for every other plugin.
   */
  readonly nativeInputPreview?: string | undefined;
}
interface Frame {
  readonly bytes: Uint8Array;
  readonly contentType: "image/png" | "image/jpeg";
  readonly observation: PluginPreviewObservation;
  readonly image: FeaturePreviewCapture;
}
interface RetainedFrame extends Frame {
  references: number;
}
interface Session {
  readonly nativeInput?: NativeInputCaller;
  snapshot: PluginPreviewSession;
  readonly registration: Registration;
  /** The native input grant that admitted this session. Any later change retires it. */
  readonly grant: string | undefined;
  readonly cancelled: Deferred.Deferred<void>;
  frame: RetainedFrame | undefined;
  readonly deliveries: Map<FeaturePreviewDelivery, RetainedFrame>;
  capturedAt: number;
  input:
    | {
        readonly mediaId: string;
        readonly receipt: string;
        readonly capturedAt: number;
        readonly delivery: FeaturePreviewDelivery | undefined;
      }
    | undefined;
  clicking: boolean;
  pending: Deferred.Deferred<Frame, PluginPreviewError> | undefined;
}

export interface FeaturePreviewDelivery {
  readonly sessions: Set<Session>;
  closed: boolean;
  readonly read: (
    handle: PluginPreviewHandle,
    mediaId: string,
  ) => Effect.Effect<Frame, PluginPreviewError>;
}

export class FeaturePreviews extends Context.Service<
  FeaturePreviews,
  {
    readonly register: (
      registration: Registration,
    ) => Effect.Effect<void, PluginPreviewError, Scope.Scope>;
    readonly previewEvents: (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      commandType?: string,
    ) => Effect.Effect<void>;
    readonly nativeInputRequests: (
      threadId: ThreadId,
    ) => ReadonlyMap<RunId, NativeInputRequest> | undefined;
    readonly bind: (input: {
      readonly nativeInput?: NativeInputCaller;
      readonly stopping?: boolean;
      readonly pluginId: string;
      readonly generation: string;
      readonly scope: PluginOperationScope;
      readonly operationId: string;
      readonly delivery?: FeaturePreviewDelivery | undefined;
    }) => Effect.Effect<PublicFeaturePreviews["Service"], never, Scope.Scope>;
    readonly bindDelivery: () => Effect.Effect<FeaturePreviewDelivery, never, Scope.Scope>;
    readonly watch: (
      environmentId: EnvironmentId,
      principal: Principal,
    ) => Stream.Stream<PluginPreviewSnapshot, PluginPreviewError>;
    readonly frame: (
      input: PluginPreviewSessionInput,
      principal: Principal,
    ) => Effect.Effect<Frame, PluginPreviewError>;
    readonly click: (
      input: PluginPreviewClickInput,
      principal: Principal,
    ) => Effect.Effect<void, PluginPreviewError>;
    readonly stop: (
      input: PluginPreviewSessionInput,
      principal: Principal,
    ) => Effect.Effect<void, PluginPreviewError>;
    readonly stopThread: (threadId: ThreadId, deleted?: boolean) => Effect.Effect<void>;
    /** End every native input session of every plugin, as when the Mac's access changes. */
    readonly endNativeInput: Effect.Effect<void>;
    /** Read the host grants of one plugin's declared native preview. Never requests one. */
    readonly readiness: (
      pluginId: string,
    ) => Effect.Effect<PluginPreviewReadiness, PluginPreviewError>;
  }
>()("t3/plugins/FeaturePreviews") {}

const decodeClick = Schema.decodeEffect(PluginPreviewClickInput);
const decodeCapture = Schema.decodeUnknownEffect(FeaturePreviewCapture);
const decodeTarget = Schema.decodeUnknownEffect(PluginPreviewTarget);
const decodeHandle = Schema.decodeUnknownEffect(PluginPreviewHandle);
const decodeSessionInput = Schema.decodeUnknownEffect(PluginPreviewSessionInput);
const decodeReadiness = Schema.decodeUnknownEffect(PluginPreviewReadiness);
const isPreviewError = Schema.is(PluginPreviewError);
const adapterFailure = (cause: Cause.Cause<unknown>, code: "capture" | "input-uncertain") => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (!isPreviewError(error)) return new PluginPreviewError({ code });
  const { reason } = error;
  // Older companions report receipt expiry as a capture error, before invoking the CLI.
  if (
    code === "input-uncertain" &&
    (error.code === "unavailable" || error.code === "capture") &&
    (reason === "stale-observation" || reason === "background-click-refused")
  )
    return new PluginPreviewError({ code: "unavailable", reason });
  return new PluginPreviewError({ code, ...(reason && { reason }) });
};
const failAs =
  (code: PluginPreviewError["code"]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logDebug(`FeaturePreviews ${code}`, {
          errorType: error instanceof Error ? error.name : typeof error,
        }),
      ),
      Effect.mapError(() => new PluginPreviewError({ code })),
    );
const keyOf = (pluginId: string, previewId: string) => pluginId + "\0" + previewId;
const isNativePreview = ({ nativeInputPreview, implementation }: Registration) =>
  nativeInputPreview === implementation.declaration.localId;
const MAX_SESSIONS = 128;
const MAX_CAPTURES = 16;
const MAX_MEDIA_BYTES = 67_108_864;
const CAPTURE_INTERVAL_MS = 1000;
const INPUT_MAX_AGE_MS = 10_000;

const make = Effect.gen(function* () {
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const clock = yield* Clock.Clock;
  const ownerScope = yield* Scope.Scope;
  const access = yield* NativeInputAccess.NativeInputAccess;
  const snapshots = yield* SubscriptionRef.make<PluginPreviewSnapshot>({ sessions: [] });
  const registrations = new Map<string, Registration>();
  const sessions = new Map<string, Session>();
  // Grants exist only in this host. Copy on admission so a pending call cannot inherit a later request.
  const requests = new Map<ThreadId, Map<RunId, NativeInputRequest>>();
  const authorized = (caller: NativeInputCaller) =>
    requests.get(caller.request.threadId)?.get(caller.request.runId) === caller.request;
  const epochs = new Map<ThreadId, { epoch: number; binds: number }>();
  const epochOf = (threadId: ThreadId) => epochs.get(threadId)?.epoch ?? 0;
  const bumpEpoch = (threadId: ThreadId) => {
    const record = epochs.get(threadId);
    if (record === undefined) return;
    record.epoch++;
  };
  let mediaBytes = 0;
  let activeCaptures = 0;

  const publish = () =>
    SubscriptionRef.set(snapshots, {
      sessions: [...sessions.values()].map((session) => session.snapshot),
    });
  const retain = (frame: RetainedFrame) => {
    if (frame.references++ === 0) mediaBytes += frame.bytes.byteLength;
  };
  const release = (frame: RetainedFrame | undefined) => {
    if (frame && --frame.references === 0) mediaBytes -= frame.bytes.byteLength;
  };
  const clearViewerFrame = (session: Session) => {
    release(session.frame);
    session.frame = undefined;
  };
  const clearDelivery = (session: Session, delivery: FeaturePreviewDelivery) => {
    release(session.deliveries.get(delivery));
    session.deliveries.delete(delivery);
    delivery.sessions.delete(session);
  };
  const clearFrames = (session: Session) => {
    clearViewerFrame(session);
    for (const delivery of session.deliveries.keys()) clearDelivery(session, delivery);
  };
  const native = ({ registration }: Session) => registration.nativeInputPreview !== undefined;
  const granted = (session: Session) =>
    !native(session) || (session.grant !== undefined && access.current()?.id === session.grant);
  const current = (session: Session) =>
    session.snapshot.status === "active" &&
    (!session.nativeInput || authorized(session.nativeInput)) &&
    granted(session) &&
    session.registration.isCurrent() &&
    registrations.get(keyOf(session.snapshot.pluginId, session.snapshot.previewId)) ===
      session.registration;

  const validateScope = Effect.fn("FeaturePreviews.validateScope")(function* (
    scope: PluginOperationScope,
  ) {
    if (scope.environmentId !== environmentId)
      return yield* new PluginPreviewError({ code: "invalid-scope" });
    const thread = yield* threads.findThread(scope.threadId).pipe(failAs("internal"));
    const project = yield* projects.get(scope.projectId).pipe(failAs("internal"));
    if (
      thread === null ||
      thread.deletedAt !== null ||
      thread.projectId !== scope.projectId ||
      Option.isNone(project)
    )
      return yield* new PluginPreviewError({ code: "invalid-scope" });
  });
  const lookup = Effect.fn("FeaturePreviews.lookup")(function* (
    input: PluginPreviewSessionInput,
    principal: Principal,
    permission: AuthEnvironmentScope,
  ) {
    if (!principal.scopes.includes(permission))
      return yield* new PluginPreviewError({ code: "forbidden" });
    const request = yield* decodeSessionInput(input).pipe(failAs("invalid-input"));
    const session = sessions.get(request.sessionId);
    if (
      request.environmentId !== environmentId ||
      session === undefined ||
      session.snapshot.incarnation !== request.incarnation ||
      session.snapshot.scope.threadId !== request.threadId
    )
      return yield* new PluginPreviewError({ code: "invalid-scope" });
    yield* validateScope(session.snapshot.scope);
    return session;
  });
  // Checked when input is admitted and again immediately before native dispatch.
  const authorizeGrantedInput = (session: Session) =>
    Effect.suspend(() => {
      if (!native(session)) return Effect.void;
      if (!granted(session))
        return Effect.fail(new PluginPreviewError({ code: "forbidden", reason: "access-off" }));
      return access.current()?.level === "full"
        ? Effect.void
        : Effect.fail(new PluginPreviewError({ code: "forbidden", reason: "observe-only" }));
    });
  const setObservation = (
    session: Session,
    observation: PluginPreviewObservation | null,
    status = session.snapshot.status,
  ) => {
    session.snapshot = Object.freeze({
      ...session.snapshot,
      status,
      observation,
      ...(session.nativeInput && { agentView: { click: null } }),
    });
  };
  const endSession = Effect.fn("FeaturePreviews.endSession")(function* (
    session: Session,
    status: "ended" | "unavailable",
  ) {
    clearFrames(session);
    session.input = undefined;
    setObservation(session, null, status);
    const pending = session.pending;
    yield* Deferred.succeed(session.cancelled, undefined);
    if (pending !== undefined) yield* Deferred.await(pending).pipe(Effect.ignoreCause);
  });

  const capture = Effect.fn("FeaturePreviews.capture")(function* (
    session: Session,
    agent?: {
      readonly operationId: string;
      readonly delivery: FeaturePreviewDelivery | undefined;
      readonly isLive: () => boolean;
    },
  ): Effect.fn.Return<Frame, PluginPreviewError> {
    const purpose = agent === undefined ? "viewer" : "agent";
    if (agent !== undefined && !agent.isLive())
      return yield* new PluginPreviewError({ code: "ended" });
    if (!current(session))
      return yield* new PluginPreviewError({
        code: session.snapshot.status === "ended" ? "ended" : "unavailable",
      });
    yield* validateScope(session.snapshot.scope);
    if (session.nativeInput && !(yield* session.nativeInput.isCurrent))
      return yield* new PluginPreviewError({ code: "forbidden" });
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (!current(session)) return yield* new PluginPreviewError({ code: "ended" });
        if (
          purpose === "viewer" &&
          session.frame !== undefined &&
          (session.nativeInput ||
            clock.currentTimeMillisUnsafe() - session.capturedAt < CAPTURE_INTERVAL_MS)
        )
          return session.frame;
        if (session.pending !== undefined) {
          const frame = yield* restore(Deferred.await(session.pending));
          return purpose === "viewer" ? frame : yield* restore(capture(session, agent));
        }
        // A viewer must never start a second native capture or contend with an agent click.
        if (session.nativeInput && purpose === "viewer")
          return yield* new PluginPreviewError({ code: "capture" });
        if (session.clicking) return yield* new PluginPreviewError({ code: "unavailable" });
        if (activeCaptures >= MAX_CAPTURES) return yield* new PluginPreviewError({ code: "limit" });
        const pending = Deferred.makeUnsafe<Frame, PluginPreviewError>();
        session.pending = pending;
        activeCaptures++;
        const work = Effect.raceFirst(
          Effect.gen(function* () {
            if (!current(session)) return yield* new PluginPreviewError({ code: "ended" });
            const captured = yield* Effect.suspend(() =>
              // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The external adapter's errors are normalized before admitting a frame.
              session.registration.implementation.capture({
                scope: session.snapshot.scope,
                target: session.snapshot.target,
                purpose,
                authorize: Effect.gen(function* () {
                  yield* validateScope(session.snapshot.scope);
                  if (session.nativeInput && !(yield* session.nativeInput.isCurrent))
                    return yield* new PluginPreviewError({ code: "forbidden" });
                  if (!current(session) || (agent && !agent.isLive()))
                    return yield* new PluginPreviewError({ code: "ended" });
                }),
              }),
            ).pipe(
              Effect.scoped,
              Effect.timeoutOrElse({
                duration: 10_000,
                orElse: () => Effect.fail(new PluginPreviewError({ code: "capture" })),
              }),
              Effect.catchCause((cause) =>
                Effect.logDebug("Preview capture failed", { failures: cause.reasons.length }).pipe(
                  Effect.andThen(Effect.fail(adapterFailure(cause, "capture"))),
                ),
              ),
              Effect.flatMap((value) => decodeCapture(value).pipe(failAs("capture"))),
            );
            if (!validPreviewImage(captured))
              return yield* new PluginPreviewError({ code: "capture" });
            const mediaId = yield* random.uuidV4();
            yield* validateScope(session.snapshot.scope);
            if (!current(session)) return yield* new PluginPreviewError({ code: "ended" });
            if (
              session.nativeInput &&
              (!(yield* session.nativeInput.isCurrent) || !current(session))
            )
              return yield* new PluginPreviewError({ code: "forbidden" });
            const observation: PluginPreviewObservation = Object.freeze({
              mediaId,
              sequence: (session.snapshot.observation?.sequence ?? 0) + 1,
              capturedAt: captured.capturedAt,
              width: captured.width,
              height: captured.height,
              purpose,
              ...(agent === undefined ? {} : { operationId: agent.operationId }),
            });
            // The capture can outlive its caller when other requests are waiting for it.
            const delivery =
              agent?.isLive() && !agent.delivery?.closed ? agent.delivery : undefined;
            const previous = session.frame;
            const previousDelivery = delivery && session.deliveries.get(delivery);
            // The viewer and a pending tool response can share the same bytes.
            const reclaimed =
              (previous?.references === (previous === previousDelivery ? 2 : 1)
                ? previous.bytes.byteLength
                : 0) +
              (previousDelivery !== previous && previousDelivery?.references === 1
                ? previousDelivery.bytes.byteLength
                : 0);
            if (mediaBytes - reclaimed + captured.bytes.byteLength > MAX_MEDIA_BYTES)
              return yield* new PluginPreviewError({ code: "limit" });
            const image = Object.freeze({
              ...captured,
              bytes: new Uint8Array(captured.bytes),
              ...(captured.geometry === undefined
                ? {}
                : {
                    geometry: Object.freeze({
                      ...captured.geometry,
                      origin: Object.freeze({ ...captured.geometry.origin }),
                      logicalSize: Object.freeze({ ...captured.geometry.logicalSize }),
                    }),
                  }),
            });
            const frame: RetainedFrame = {
              bytes: image.bytes,
              contentType: image.contentType,
              observation,
              image,
              references: 0,
            };
            clearViewerFrame(session);
            session.frame = frame;
            retain(frame);
            if (delivery) {
              clearDelivery(session, delivery);
              delivery.sessions.add(session);
              session.deliveries.set(delivery, frame);
              retain(frame);
            }
            session.capturedAt = clock.currentTimeMillisUnsafe();
            if (purpose === "agent") {
              session.input =
                image.receipt === undefined
                  ? undefined
                  : { mediaId, receipt: image.receipt, capturedAt: session.capturedAt, delivery };
            }
            setObservation(session, observation);
            yield* publish();
            if (!current(session)) return yield* new PluginPreviewError({ code: "ended" });
            return frame;
          }),
          Deferred.await(session.cancelled).pipe(
            Effect.andThen(Effect.fail(new PluginPreviewError({ code: "ended" }))),
          ),
        );
        // Capture belongs to the session: closing one viewer cannot cancel an agent or another viewer.
        yield* Effect.forkIn(
          Effect.interruptible(work).pipe(
            Effect.exit,
            Effect.flatMap((exit) =>
              Effect.sync(() => {
                // Scoped adapter finalizers have finished before the slot can be reused.
                activeCaptures--;
                if (session.pending === pending) session.pending = undefined;
              }).pipe(Effect.andThen(Deferred.done(pending, exit))),
            ),
            Effect.uninterruptible,
          ),
          ownerScope,
        );
        return yield* restore(Deferred.await(pending));
      }),
    );
  });

  const register = Effect.fn("FeaturePreviews.register")(function* (input: Registration) {
    const key = keyOf(input.pluginId, input.implementation.declaration.localId);
    if (registrations.has(key)) return yield* new PluginPreviewError({ code: "invalid-input" });
    const registration = Object.freeze({ ...input });
    registrations.set(key, registration);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (registrations.get(key) === registration) registrations.delete(key);
        for (const session of sessions.values()) {
          if (session.registration !== registration) continue;
          yield* endSession(session, session.snapshot.status === "ended" ? "ended" : "unavailable");
        }
        yield* publish();
      }),
    );
  });

  const bindDelivery = Effect.fn("FeaturePreviews.bindDelivery")(function* () {
    const delivery: FeaturePreviewDelivery = {
      sessions: new Set(),
      closed: false,
      read: Effect.fn("FeaturePreviews.readDelivery")(function* (handle, mediaId) {
        const session = sessions.get(handle.sessionId);
        if (session === undefined || session.snapshot.incarnation !== handle.incarnation)
          return yield* new PluginPreviewError({ code: "invalid-scope" });
        yield* validateScope(session.snapshot.scope);
        const frame = session.deliveries.get(delivery);
        if (!current(session) || frame?.observation.mediaId !== mediaId)
          return yield* new PluginPreviewError({ code: "invalid-scope" });
        return frame;
      }),
    };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        delivery.closed = true;
        for (const session of delivery.sessions) clearDelivery(session, delivery);
      }),
    );
    return delivery;
  });

  const bind: FeaturePreviews["Service"]["bind"] = Effect.fn("FeaturePreviews.bind")(
    function* (input) {
      const threadId = input.scope.threadId;
      // Registered before the invocation can open anything, so a Stop between now and then bumps it.
      const record = epochs.get(threadId);
      const epoch = record?.epoch ?? 0;
      if (record === undefined) epochs.set(threadId, { epoch, binds: 1 });
      else record.binds++;
      const caller = input.nativeInput;
      const admittedRequest = (nativeInput: boolean) =>
        !nativeInput ||
        (caller !== undefined && caller.request.threadId === threadId && authorized(caller));
      let live = true;
      const agent = {
        operationId: input.operationId,
        delivery: input.delivery,
        isLive: () => live,
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          live = false;
          const current = epochs.get(threadId);
          if (current === undefined || --current.binds > 0) return;
          epochs.delete(threadId);
        }),
      );
      const owned = Effect.fn("FeaturePreviews.owned")(function* (
        inputHandle: PluginPreviewHandle,
      ) {
        if (!live) return yield* new PluginPreviewError({ code: "ended" });
        const handle = yield* decodeHandle(inputHandle).pipe(failAs("invalid-input"));
        const session = sessions.get(handle.sessionId);
        if (
          session === undefined ||
          session.snapshot.incarnation !== handle.incarnation ||
          !admittedRequest(native(session)) ||
          session.nativeInput?.request !== caller?.request ||
          session.nativeInput?.sessionId !== caller?.sessionId ||
          session.snapshot.pluginId !== input.pluginId ||
          session.snapshot.generation !== input.generation ||
          session.snapshot.scope.environmentId !== input.scope.environmentId ||
          session.snapshot.scope.projectId !== input.scope.projectId ||
          session.snapshot.scope.threadId !== input.scope.threadId
        )
          return yield* new PluginPreviewError({ code: "invalid-scope" });
        yield* validateScope(session.snapshot.scope);
        if (!live) return yield* new PluginPreviewError({ code: "ended" });
        return session;
      });
      return PublicFeaturePreviews.of({
        ...(caller && { selectionScope: caller.request.selectionScope }),
        open: Effect.fn("FeaturePreviews.open")(function* (previewId, target) {
          if (!live) return yield* new PluginPreviewError({ code: "ended" });
          const registration = registrations.get(keyOf(input.pluginId, previewId));
          if (!registration?.isCurrent() || registration.generation !== input.generation)
            return yield* new PluginPreviewError({ code: "unavailable" });
          if (epoch !== epochOf(threadId)) return yield* new PluginPreviewError({ code: "ended" });
          const nativeInput = registration.nativeInputPreview !== undefined;
          const grant = nativeInput ? access.current()?.id : undefined;
          if (nativeInput && grant === undefined)
            return yield* new PluginPreviewError({ code: "forbidden", reason: "access-off" });
          const admitted = () =>
            live &&
            admittedRequest(nativeInput) &&
            (grant === undefined || access.current()?.id === grant) &&
            registration.isCurrent() &&
            registrations.get(keyOf(input.pluginId, previewId)) === registration &&
            epoch === epochOf(threadId);
          yield* validateScope(input.scope);
          const resolved = yield* decodeTarget(target).pipe(failAs("invalid-input"));
          if (!admitted()) return yield* new PluginPreviewError({ code: "ended" });
          const handle = { sessionId: yield* random.uuidV4(), incarnation: yield* random.uuidV4() };
          if (!admitted()) return yield* new PluginPreviewError({ code: "ended" });
          for (const existing of sessions.values()) {
            if (
              existing.registration === registration &&
              existing.nativeInput?.request === caller?.request &&
              existing.nativeInput?.sessionId === caller?.sessionId &&
              existing.snapshot.scope.projectId === input.scope.projectId &&
              existing.snapshot.scope.threadId === input.scope.threadId &&
              existing.snapshot.target.sourceSessionId === resolved.sourceSessionId &&
              existing.snapshot.target.executionHostId === resolved.executionHostId &&
              existing.snapshot.target.targetId === resolved.targetId
            ) {
              if (!current(existing)) continue;
              if (existing.snapshot.target.title !== resolved.title) {
                existing.snapshot = Object.freeze({
                  ...existing.snapshot,
                  target: Object.freeze(resolved),
                });
                yield* publish();
              }
              if (!current(existing) || !admitted())
                return yield* new PluginPreviewError({ code: "ended" });
              return {
                sessionId: existing.snapshot.sessionId,
                incarnation: existing.snapshot.incarnation,
              };
            }
          }
          // Retain ended metadata for reconnect, bounded independently of image storage.
          if (sessions.size >= MAX_SESSIONS) {
            const old = [...sessions.values()].find(
              (session) => session.snapshot.status !== "active",
            );
            if (old === undefined) return yield* new PluginPreviewError({ code: "limit" });
            clearFrames(old);
            sessions.delete(old.snapshot.sessionId);
          }
          const snapshot: PluginPreviewSession = Object.freeze({
            ...handle,
            scope: Object.freeze({ ...input.scope }),
            pluginId: input.pluginId,
            releaseId: registration.releaseId,
            generation: input.generation,
            previewId,
            previewTitle: registration.implementation.declaration.title,
            target: Object.freeze(resolved),
            status: "active",
            observation: null,
            ...(caller && { agentView: { click: null } }),
          });
          sessions.set(handle.sessionId, {
            ...(caller && { nativeInput: caller }),
            snapshot,
            registration,
            grant,
            cancelled: Deferred.makeUnsafe<void>(),
            frame: undefined,
            deliveries: new Map(),
            capturedAt: 0,
            input: undefined,
            clicking: false,
            pending: undefined,
          });
          yield* publish();
          if (!admitted()) return yield* new PluginPreviewError({ code: "ended" });
          return handle;
        }),
        end: Effect.fn("FeaturePreviews.end")(function* (handle) {
          const session = yield* owned(handle);
          if (native(session) && input.stopping) {
            if (!current(session)) return yield* new PluginPreviewError({ code: "ended" });
            return yield* stopSessions(threadId, false, "native-input");
          }
          yield* endSession(session, "ended");
          yield* publish();
        }),
        observe: Effect.fn("FeaturePreviews.observe")(function* (handle) {
          const session = yield* owned(handle);
          const frame = yield* capture(session, agent);
          if (!live || !current(session)) return yield* new PluginPreviewError({ code: "ended" });
          return {
            observation: frame.observation,
            image: { ...frame.image, bytes: frame.bytes.slice() },
          };
        }),
      });
    },
  );
  const stopSessions = Effect.fn("FeaturePreviews.stopSessions")(function* (
    threadId: ThreadId,
    deleted: boolean,
    target: "thread" | "native-input" | NativeInputRequest,
  ) {
    if (target === "thread") bumpEpoch(threadId);
    const turns = requests.get(threadId);
    const revoked = typeof target === "object" ? [target] : turns?.values();
    if (typeof target === "object") turns?.delete(target.runId);
    if (typeof target !== "object" || !turns?.size) requests.delete(threadId);
    const affected = [...sessions.values()].filter(
      (session) =>
        session.snapshot.scope.threadId === threadId &&
        (target === "thread" ||
          (target === "native-input" ? native(session) : session.nativeInput?.request === target)),
    );
    for (const session of affected) {
      clearFrames(session);
      session.input = undefined;
      setObservation(session, null, "ended");
      if (deleted) sessions.delete(session.snapshot.sessionId);
    }
    if (revoked) {
      for (const request of revoked) yield* Deferred.succeed(request.cancelled, undefined);
    }
    // Core Stop must reach provider cancellation even when adapter cleanup is slow.
    yield* Effect.forEach(affected, (session) => Deferred.succeed(session.cancelled, undefined), {
      discard: true,
    });
    if (affected.length > 0) yield* publish();
  });
  // A change of access stops native input as Stop does, so later work needs a new user request.
  const endNativeInput = Effect.gen(function* () {
    const threads = new Set(requests.keys());
    for (const session of sessions.values())
      if (native(session)) threads.add(session.snapshot.scope.threadId);
    for (const threadId of threads) yield* stopSessions(threadId, false, "native-input");
  }).pipe(Effect.withSpan("FeaturePreviews.endNativeInput"));
  const readiness = Effect.fn("FeaturePreviews.readiness")(function* (pluginId: string) {
    const registration = [...registrations.values()].find(
      (candidate) =>
        candidate.pluginId === pluginId && isNativePreview(candidate) && candidate.isCurrent(),
    );
    const read = registration?.implementation.readiness;
    if (!registration || read === undefined)
      return yield* new PluginPreviewError({
        code: "unavailable",
        reason: "companion-unavailable",
      });
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The external adapter's errors and value are normalized here.
    const result = yield* Effect.suspend(() => read).pipe(
      Effect.timeoutOrElse({
        duration: 10_000,
        orElse: () =>
          Effect.fail(
            new PluginPreviewError({ code: "unavailable", reason: "driver-unavailable" }),
          ),
      }),
      Effect.catchCause((cause) => Effect.fail(adapterFailure(cause, "capture"))),
      Effect.flatMap((value) =>
        decodeReadiness(value).pipe(
          Effect.tapError(() => Effect.logDebug("Preview readiness did not match its schema")),
          Effect.mapError(
            () => new PluginPreviewError({ code: "capture", reason: "driver-incompatible" }),
          ),
        ),
      ),
    );
    const key = keyOf(pluginId, registration.implementation.declaration.localId);
    if (!registration.isCurrent() || registrations.get(key) !== registration)
      return yield* new PluginPreviewError({ code: "unavailable" });
    return result;
  });
  return FeaturePreviews.of({
    register,
    bind,
    bindDelivery,
    stopThread: Effect.fn("FeaturePreviews.stopThread")((threadId, deleted = false) =>
      stopSessions(threadId, deleted, "thread"),
    ),
    endNativeInput,
    readiness,
    nativeInputRequests: (threadId) => requests.get(threadId),
    previewEvents: Effect.fn("FeaturePreviews.previewEvents")(function* (events, commandType) {
      // Requests are admitted only while a plugin's declared native preview is registered.
      if (![...registrations.values()].some(isNativePreview)) return;
      const open = (
        threadId: ThreadId,
        runId: RunId,
        continues?: FeatureNativeInputContinuation,
      ) => {
        const turns = new Map(requests.get(threadId));
        turns.set(runId, {
          threadId,
          runId,
          ...(continues && { continues }),
          selectionScope: Object.freeze({}),
          cancelled: Deferred.makeUnsafe<void>(),
        });
        requests.set(threadId, turns);
      };
      // A steer joins the run's open request. With none, it opens one for plugins that declare steers.
      const steer = (threadId: ThreadId, runId: RunId) => {
        if (!requests.get(threadId)?.has(runId)) open(threadId, runId, "steer");
      };
      for (const { event } of events) {
        const threadId = event.threadId;
        if (event.type === "run.updated" && event.payload.completedAt !== null) {
          const { id: ended, userMessageId } = event.payload;
          const request = requests.get(threadId)?.get(ended);
          if (request) yield* stopSessions(threadId, false, request);
          // A queued message sent on as a steer takes its request to the run it joins.
          for (const { event: moved } of events)
            if (
              moved.type === "message.updated" &&
              moved.threadId === threadId &&
              moved.payload.id === userMessageId &&
              moved.payload.runId !== null &&
              moved.payload.runId !== ended &&
              carriesRequest(request !== undefined, moved.payload)
            )
              steer(threadId, moved.payload.runId);
          continue;
        }
        if (event.type === "message.updated") {
          const joined = event.payload.runId;
          // A person's message into a run that this commit did not create is a steer.
          if (
            joined !== null &&
            isPersonsSteer(commandType, event.payload) &&
            !events.some(
              ({ event: created }) =>
                created.type === "run.created" && created.payload.id === joined,
            )
          )
            steer(threadId, joined);
          continue;
        }
        // A committed user dispatch can be queued. MCP must also prove this run is active.
        if (
          event.type !== "run.created" ||
          (commandType !== "message.dispatch" && commandType !== "thread.create")
        )
          continue;
        const { id: runId, userMessageId } = event.payload;
        if (
          !events.some(
            ({ event: message }) =>
              message.type === "message.updated" &&
              message.threadId === threadId &&
              message.payload.runId === runId &&
              message.payload.id === userMessageId &&
              isPersonsMessage(message.payload),
          )
        )
          continue;
        open(threadId, runId);
      }
    }),
    watch: (requestedEnvironment, principal) => {
      if (!principal.scopes.includes(AuthOrchestrationReadScope))
        return Stream.fail(new PluginPreviewError({ code: "forbidden" }));
      if (requestedEnvironment !== environmentId)
        return Stream.fail(new PluginPreviewError({ code: "invalid-scope" }));
      return SubscriptionRef.changes(snapshots).pipe(
        Stream.mapEffect((snapshot) =>
          Effect.gen(function* () {
            const valid = yield* Effect.filter(snapshot.sessions, (session) =>
              validateScope(session.scope).pipe(
                Effect.as(true),
                Effect.catchIf(
                  (error) => error.code === "invalid-scope",
                  () => Effect.succeed(false),
                ),
              ),
            );
            return { sessions: valid };
          }),
        ),
      );
    },
    frame: Effect.fn("FeaturePreviews.frame")(function* (input, principal) {
      const session = yield* lookup(input, principal, AuthOrchestrationReadScope);
      const result = yield* capture(session);
      yield* lookup(input, principal, AuthOrchestrationReadScope);
      if (!current(session)) return yield* new PluginPreviewError({ code: "ended" });
      return result;
    }),
    click: Effect.fn("FeaturePreviews.click")(function* (input, principal) {
      const session = yield* lookup(input, principal, AuthNativeInputScope);
      const request = yield* decodeClick(input).pipe(failAs("invalid-input"));
      if (
        native(session) &&
        (!session.nativeInput || principal.nativeInputSessionId !== session.nativeInput.sessionId)
      )
        return yield* new PluginPreviewError({ code: "forbidden" });
      yield* authorizeGrantedInput(session);
      yield* principal.authorizeInput ?? Effect.void;
      if (session.nativeInput && !(yield* session.nativeInput.isCurrent))
        return yield* new PluginPreviewError({ code: "forbidden" });
      const observation = session.input;
      const click = session.registration.implementation.click;
      if (
        !current(session) ||
        session.clicking ||
        session.pending !== undefined ||
        observation?.mediaId !== request.mediaId ||
        click === undefined
      )
        return yield* new PluginPreviewError({ code: "unavailable" });
      const expired = () => {
        const age = clock.currentTimeMillisUnsafe() - observation.capturedAt;
        return age < 0 || age > INPUT_MAX_AGE_MS;
      };
      if (expired()) {
        session.input = undefined;
        return yield* new PluginPreviewError({ code: "unavailable", reason: "stale-observation" });
      }
      const receipt = observation.receipt;
      // Claim synchronously before yielding to adapter code. Reconnects and retries cannot reuse the frame.
      if (!session.nativeInput) clearViewerFrame(session);
      if (observation.delivery) clearDelivery(session, observation.delivery);
      session.input = undefined;
      session.clicking = true;
      const size = session.frame?.image.geometry?.logicalSize;
      const showTarget =
        session.nativeInput && size && request.x < size.width && request.y < size.height;
      if (showTarget) {
        session.snapshot = Object.freeze({
          ...session.snapshot,
          agentView: { click: { x: request.x / size.width, y: request.y / size.height } },
        });
      }
      return yield* Effect.raceFirst(
        Effect.andThen(showTarget ? Effect.suspend(publish) : Effect.void, () => {
          if (!current(session)) return Effect.fail(new PluginPreviewError({ code: "ended" }));
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Normalize external adapter failures before crossing the RPC boundary.
          return click({
            target: session.snapshot.target,
            receipt,
            authorize: Effect.gen(function* () {
              yield* validateScope(session.snapshot.scope);
              yield* authorizeGrantedInput(session);
              yield* principal.authorizeInput ?? Effect.void;
              if (session.nativeInput && !(yield* session.nativeInput.isCurrent))
                return yield* new PluginPreviewError({ code: "forbidden" });
              if (!current(session)) return yield* new PluginPreviewError({ code: "ended" });
              if (expired())
                return yield* new PluginPreviewError({
                  code: "unavailable",
                  reason: "stale-observation",
                });
            }),
            x: request.x,
            y: request.y,
          });
        }).pipe(Effect.scoped),
        Deferred.await(session.cancelled).pipe(
          Effect.andThen(Effect.fail(new PluginPreviewError({ code: "input-uncertain" }))),
        ),
      ).pipe(
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () =>
            Effect.fail(
              new PluginPreviewError({ code: "input-uncertain", reason: "input-timeout" }),
            ),
        }),
        Effect.catchCause((cause) => Effect.fail(adapterFailure(cause, "input-uncertain"))),
        Effect.ensuring(
          Effect.sync(() => {
            session.clicking = false;
          }),
        ),
      );
    }),
    stop: Effect.fn("FeaturePreviews.stop")(function* (input, principal) {
      const session = yield* lookup(input, principal, AuthPreviewOperateScope);
      if (native(session)) {
        if (!current(session)) return yield* new PluginPreviewError({ code: "ended" });
        return yield* stopSessions(session.snapshot.scope.threadId, false, "native-input");
      }
      bumpEpoch(session.snapshot.scope.threadId);
      yield* endSession(session, "ended");
      yield* publish();
    }),
  });
});

export const layer = Layer.effect(FeaturePreviews, make);
