import { AuthOrchestrationOperateScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { ProjectId, SecretRef, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { BrowserCredentialReceipt } from "@t3tools/contracts/browserCredential";
import type {
  OrchestrationV2TurnItem,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { SecretRequestError, SecretDestination } from "@t3tools/contracts/secretRequest";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import type { SecretProviderDriverServices } from "@t3tools/secret-provider-core/server/driver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import type { McpThreadCaller } from "../mcp/McpInvocationContext.ts";
import * as BrowserCredentialTargets from "../preview/BrowserCredentialTargets.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../serverSettings.ts";
import * as Catalog from "./SecretProviderCatalog.ts";

const APPROVAL_TTL_MS = 2 * 60 * 1000;
const MAX_APPROVALS = 256;
const decodeConfigWith = Schema.decodeUnknownOption<Schema.Codec<unknown, unknown>>;
const encodeSnapshot = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const requiredScopes = [AuthOrchestrationOperateScope, AuthProvidersManageScope] as const;
const isDestination = Schema.is(SecretDestination);
const unavailable = () => new SecretRequestError({ reason: "ref_unavailable" });
const unreadable = () => new SecretRequestError({ reason: "reference_unreadable" });
const stopped = () => new SecretRequestError({ reason: "agent_stopped" });
const fieldEnded = () => new SecretRequestError({ reason: "browser_field_ended" });

/** `uncertain`: the value was sent to the page, but nobody saw whether it was accepted. */
export type SecretUseEnd = "used" | "uncertain" | "expired" | "revoked";

type RequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;

interface ApprovalInput {
  readonly threadId: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly ref: SecretRef;
  /** Exactly one of these: a vault reference, or a value typed for a captured browser field. */
  readonly reference?: SecretReference;
  readonly value?: string;
  readonly principal: AuthenticatedSession;
}

export interface DeliveryInput {
  readonly approvalId: string;
  readonly ref: SecretRef;
  readonly projectId: ProjectId;
  readonly delivery: "secretRef" | "file";
  readonly caller: McpThreadCaller | undefined;
  readonly destination: SecretDestination;
  /** Told how the delivery ended, so the card can say when a fresh request is needed. */
  readonly onEnd?: ((end: SecretUseEnd) => Effect.Effect<void>) | undefined;
  /** What a browser fill really did; without it, a sink that succeeded used the value. */
  readonly outcome?: (() => BrowserCredentialReceipt["outcome"]) | undefined;
}

export class ApprovedSecretUse extends Context.Service<
  ApprovedSecretUse,
  {
    readonly approve: <E, R>(
      input: ApprovalInput,
      persist: (approvalId: string) => Effect.Effect<void, E, R>,
      /** Told when the approval ends before the agent claims it. */
      onLapse?: (end: "expired" | "revoked") => Effect.Effect<void>,
    ) => Effect.Effect<void, E | SecretRequestError, R>;
    /** `sink` receives the one destination the approval is bound to; it writes nowhere else. */
    readonly deliver: <A, E, R>(
      input: DeliveryInput,
      sink: (
        value: string,
        validate: Effect.Effect<void, SecretRequestError>,
        destination: SecretDestination,
      ) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | SecretRequestError, R>;
  }
>()("t3/secrets/ApprovedSecretUse") {}

const isDeliverable = (value: string | undefined): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= 1024 * 1024;

const requestDescriptor = (item: RequestItem) =>
  encodeSnapshot([
    item.id,
    item.threadId,
    item.runId,
    item.nodeId,
    item.label,
    item.reason,
    item.url,
    item.placeholder,
    item.delivery,
    item.fields,
    item.browserUse,
  ]);

const make = Effect.gen(function* () {
  const catalog = yield* Catalog.SecretProviderCatalog;
  const settings = yield* Settings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sessions = yield* SessionStore.SessionStore;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const browserTargets = yield* Effect.serviceOption(
    BrowserCredentialTargets.BrowserCredentialTargets,
  );
  const random = yield* SecureRandom.SecureRandom;
  const driverContext = yield* Effect.context<SecretProviderDriverServices>();
  const drivers = new Map(
    catalog.drivers.map((driver) => [
      driver.kind,
      { driver, decodeConfig: decodeConfigWith(driver.definition.configSchema) },
    ]),
  );
  let open = true;

  const readRequest = Effect.fn("ApprovedSecretUse.readRequest")(function* (
    input: Pick<ApprovalInput, "threadId" | "turnItemId">,
  ) {
    const records = yield* threads
      .getThreadRecords(input.threadId, ["runs", "turnItems", "providerThreads"], {
        turnItemTypes: ["secret_request", "run_interrupt_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError(() => stopped()));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    if (item?.type !== "secret_request" || item.runId === null || item.nodeId === null)
      return yield* stopped();
    const run = records.runs.find((candidate) => candidate.id === item.runId);
    const active = ThreadManagement.latestActiveRun(records);
    if (
      records.thread.archivedAt !== null ||
      records.thread.deletedAt !== null ||
      run === undefined ||
      active?.id !== run.id ||
      ThreadManagement.isTerminalRunStatus(run.status) ||
      records.turnItems.some(
        (candidate) =>
          candidate.type === "run_interrupt_request" &&
          candidate.runId === run.id &&
          candidate.status !== "cancelled",
      ) ||
      run.rootNodeId !== item.nodeId ||
      run.providerThreadId === null
    )
      return yield* stopped();
    const providerThread = records.providerThreads.find(
      (candidate) => candidate.id === run.providerThreadId,
    );
    if (
      providerThread === undefined ||
      providerThread.providerSessionId === null ||
      providerThread.providerInstanceId !== run.providerInstanceId ||
      providerThread.status === "closed" ||
      providerThread.status === "archived" ||
      providerThread.status === "error"
    )
      return yield* stopped();
    return {
      projectId: records.thread.projectId,
      item,
      descriptor: requestDescriptor(item),
      runId: run.id,
      runOrdinal: run.ordinal,
      nodeId: item.nodeId,
      attemptId: run.activeAttemptId,
      providerThreadId: providerThread.id,
      providerSessionId: providerThread.providerSessionId,
      providerInstanceId: run.providerInstanceId,
    };
  });

  type Request = Effect.Success<ReturnType<typeof readRequest>>;
  interface Grant {
    readonly input: ApprovalInput;
    readonly request: Request;
    readonly revision: string;
    readonly ready: Deferred.Deferred<void, SecretRequestError>;
    readonly deadline: number;
    readonly sequence: number;
    checkedSequence: number;
    readonly cancelled: Deferred.Deferred<void>;
    phase: "approving" | "ready" | "claimed";
    invalid: boolean;
    fieldEnded?: boolean;
  }
  const refusal = (grant: Grant) => (grant.fieldEnded === true ? fieldEnded() : unavailable());
  const grants = new Map<string, Grant>();
  const requests = new Map<string, number>();

  const requesterEnabled = (current: ServerSettings, request: Request) =>
    resolveProjectProviderInstanceEnabled(current, request.projectId, request.providerInstanceId);

  const configuredProvider = (
    current: ServerSettings,
    reference: SecretReference,
    request: Request,
  ) => {
    const provider = Object.hasOwn(current.secretProviders, reference.provider)
      ? current.secretProviders[reference.provider]
      : undefined;
    if (
      provider === undefined ||
      !catalog.isAvailable(provider.kind) ||
      !requesterEnabled(current, request)
    )
      return undefined;
    return provider;
  };

  const configurationSnapshot = (reference: SecretReference | undefined, request: Request) =>
    settings
      .getSecretUseSnapshot({
        ...(reference === undefined ? {} : { secretProviderId: reference.provider }),
        providerInstanceId: request.providerInstanceId,
        projectId: request.projectId,
      })
      .pipe(Effect.mapError(() => unavailable()));

  type ConfigurationSnapshot = Effect.Success<ReturnType<typeof configurationSnapshot>>;
  const configurationMatches = (snapshot: ConfigurationSnapshot, grant: Grant) =>
    snapshot.revision === grant.revision &&
    (grant.input.reference === undefined
      ? requesterEnabled(snapshot.settings, grant.request)
      : configuredProvider(snapshot.settings, grant.input.reference, grant.request) !== undefined);

  const checkPrincipal = Effect.fn("ApprovedSecretUse.checkPrincipal")(function* (
    principal: AuthenticatedSession,
    external: boolean,
  ) {
    const scopes = external ? requiredScopes : [AuthOrchestrationOperateScope];
    if (!scopes.every((scope) => principal.scopes.includes(scope))) return yield* unavailable();
    const now = yield* Clock.currentTimeMillis;
    const active = yield* sessions.listActive().pipe(Effect.mapError(() => unavailable()));
    const session = active.find((candidate) => candidate.sessionId === principal.sessionId);
    if (
      session === undefined ||
      session.subject !== principal.subject ||
      session.method !== principal.method ||
      session.expiresAt.epochMilliseconds <= now ||
      !scopes.every((scope) => session.scopes.includes(scope))
    )
      return yield* unavailable();
  });

  const observe = Effect.fn("ApprovedSecretUse.observe")(function* (
    grant: Grant,
    stored: OrchestrationV2StoredEvent,
  ) {
    if (stored.sequence <= grant.checkedSequence) return;
    const { event } = stored;
    let invalid = false;
    if (event.threadId === grant.input.threadId) {
      switch (event.type) {
        case "thread.archived":
        case "thread.unarchived":
        case "thread.deleted":
        case "thread.created":
        case "thread.provider-switched":
          invalid = true;
          break;
        case "provider-session.detached":
          invalid = event.payload.providerSessionId === grant.request.providerSessionId;
          break;
        case "run.created":
        case "run.updated":
          invalid =
            (event.payload.id !== grant.request.runId &&
              ThreadManagement.isActiveRun(event.payload) &&
              event.payload.ordinal > grant.request.runOrdinal) ||
            (event.payload.id === grant.request.runId &&
              (ThreadManagement.isTerminalRunStatus(event.payload.status) ||
                event.payload.rootNodeId !== grant.request.nodeId ||
                event.payload.activeAttemptId !== grant.request.attemptId ||
                event.payload.providerInstanceId !== grant.request.providerInstanceId ||
                event.payload.providerThreadId !== grant.request.providerThreadId));
          break;
        case "provider-thread.updated":
          invalid =
            event.payload.id === grant.request.providerThreadId &&
            (event.payload.providerSessionId !== grant.request.providerSessionId ||
              event.payload.providerInstanceId !== grant.request.providerInstanceId ||
              event.payload.status === "closed" ||
              event.payload.status === "archived" ||
              event.payload.status === "error");
          break;
        case "turn-item.updated":
          invalid =
            (event.payload.type === "run_interrupt_request" &&
              event.payload.runId === grant.request.runId) ||
            (event.payload.id === grant.input.turnItemId &&
              (event.payload.type !== "secret_request" ||
                requestDescriptor(event.payload) !== grant.request.descriptor ||
                event.payload.secretStatus === "cancelled" ||
                event.payload.secretStatus === "declined" ||
                (grant.phase !== "approving" && event.payload.secretStatus !== "saved")));
          break;
      }
    }
    if (invalid) {
      grant.invalid = true;
      yield* Deferred.fail(grant.ready, stopped());
      yield* Deferred.succeed(grant.cancelled, undefined);
      return yield* stopped();
    }
    grant.checkedSequence = Math.max(grant.checkedSequence, stored.sequence);
  });

  const catchUp = Effect.fn("ApprovedSecretUse.catchUp")(function* (grant: Grant) {
    const through = yield* threads
      .getThreadEventSequence(grant.input.threadId)
      .pipe(Effect.mapError(() => stopped()));
    if (through <= grant.checkedSequence) return;
    // Await the durable history through this high-water mark before admission. A live race
    // alone could let a fast vault read beat replay of an earlier archive/unarchive pair.
    yield* threads
      .streamStoredEventsFrom({
        threadId: grant.input.threadId,
        afterSequence: grant.checkedSequence,
      })
      .pipe(
        Stream.takeUntil((stored) => stored.sequence >= through),
        Stream.runForEach((stored) => observe(grant, stored)),
        Effect.mapError(() => stopped()),
      );
    if (grant.checkedSequence < through) return yield* stopped();
  });

  const validate = Effect.fn("ApprovedSecretUse.validate")(function* (
    grant: Grant,
    statuses: ReadonlyArray<RequestItem["secretStatus"]>,
  ) {
    yield* catchUp(grant);
    if (!open || grant.invalid) return yield* refusal(grant);
    if ((yield* Clock.currentTimeMillis) >= grant.deadline)
      return yield* new SecretRequestError({ reason: "ref_expired" });
    yield* checkPrincipal(grant.input.principal, grant.input.reference !== undefined);
    const current = yield* readRequest(grant.input);
    if (
      current.projectId !== grant.request.projectId ||
      current.descriptor !== grant.request.descriptor ||
      current.runId !== grant.request.runId ||
      current.nodeId !== grant.request.nodeId ||
      current.attemptId !== grant.request.attemptId ||
      current.providerThreadId !== grant.request.providerThreadId ||
      current.providerSessionId !== grant.request.providerSessionId ||
      current.providerInstanceId !== grant.request.providerInstanceId ||
      !statuses.includes(current.item.secretStatus)
    )
      return yield* stopped();
    const snapshot = yield* configurationSnapshot(grant.input.reference, grant.request);
    if (!configurationMatches(snapshot, grant)) return yield* unavailable();
    if (current.item.browserUse !== undefined) {
      if (Option.isNone(browserTargets)) return yield* unavailable();
      yield* browserTargets.value
        .validateRequest(current.item.browserUse, current.item.id)
        .pipe(Effect.mapError(() => fieldEnded()));
    }
  });

  const guarded = Effect.fn("ApprovedSecretUse.guarded")(function* <A, E, R>(
    grant: Grant,
    operation: Effect.Effect<A, E, R>,
  ) {
    const remaining = grant.deadline - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return yield* new SecretRequestError({ reason: "ref_expired" });
    const sessionInvalidated = sessions
      .awaitInvalidation(grant.input.principal.sessionId, grant.input.principal.proofKeyThumbprint)
      .pipe(
        Effect.mapError(() => unavailable()),
        Effect.andThen(Effect.fail(unavailable())),
      );
    const requestInvalidated = threads
      .streamStoredEventsFrom({ threadId: grant.input.threadId, afterSequence: grant.sequence })
      .pipe(
        Stream.runForEach((stored) => observe(grant, stored)),
        Effect.mapError(() => stopped()),
        Effect.andThen(Effect.fail(stopped())),
      );
    const result = yield* operation.pipe(
      Effect.raceFirst(sessionInvalidated),
      Effect.raceFirst(requestInvalidated),
      Effect.raceFirst(
        Deferred.await(grant.cancelled).pipe(Effect.andThen(Effect.failSync(() => refusal(grant)))),
      ),
      Effect.timeoutOption(Duration.millis(remaining)),
    );
    return Option.isSome(result)
      ? result.value
      : yield* new SecretRequestError({ reason: "ref_expired" });
  });

  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.runForEach(() =>
      Effect.forEach(
        [...grants.values()],
        (grant) =>
          configurationSnapshot(grant.input.reference, grant.request).pipe(
            Effect.map((snapshot) => configurationMatches(snapshot, grant)),
            Effect.orElseSucceed(() => false),
            Effect.flatMap((matches) => {
              if (matches) return Effect.void;
              grant.invalid = true;
              return Deferred.fail(grant.ready, unavailable()).pipe(
                Effect.andThen(Deferred.succeed(grant.cancelled, undefined)),
                Effect.asVoid,
              );
            }),
          ),
        { discard: true },
      ),
    ),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      open = false;
      for (const grant of grants.values()) {
        grant.invalid = true;
        yield* Deferred.fail(grant.ready, unavailable());
        yield* Deferred.succeed(grant.cancelled, undefined);
      }
      grants.clear();
      requests.clear();
    }),
  );

  // Ends an unused approval as soon as a delivery would refuse it, so its card stops saying saved.
  // A typed value held for a browser field is dropped with it.
  const scope = yield* Effect.scope;
  const watchApproval = (
    id: string,
    grant: Grant,
    onLapse: ((end: "expired" | "revoked") => Effect.Effect<void>) | undefined,
  ) => {
    const { browserUse } = grant.request.item;
    return guarded(
      grant,
      browserUse === undefined
        ? Effect.never
        : Option.isNone(browserTargets)
          ? Effect.succeed("revoked" as const)
          : browserTargets.value.awaitEnd(browserUse),
    ).pipe(
      Effect.catch((error) =>
        Effect.succeed(
          error.reason === "ref_expired" ? ("expired" as const) : ("revoked" as const),
        ),
      ),
      Effect.flatMap((end) =>
        Effect.gen(function* () {
          // A claimed approval is being delivered, and that delivery closes the card.
          if (grants.get(id) !== grant || grant.phase === "claimed") return;
          if (browserUse !== undefined) {
            grant.invalid = true;
            grant.fieldEnded = true;
            grants.delete(id);
            yield* Deferred.fail(grant.ready, fieldEnded());
            yield* Deferred.succeed(grant.cancelled, undefined);
          }
          if (onLapse !== undefined) yield* onLapse(end);
        }),
      ),
      Effect.forkIn(scope),
    );
  };

  const approve: ApprovedSecretUse["Service"]["approve"] = Effect.fn("ApprovedSecretUse.approve")(
    function* (input, persist, onLapse) {
      const now = yield* Clock.currentTimeMillis;
      for (const [key, deadline] of requests) if (deadline <= now) requests.delete(key);
      for (const [id, grant] of grants) if (grant.deadline <= now) grants.delete(id);
      const key = encodeSnapshot([input.threadId, input.turnItemId]);
      if (!open || requests.has(key) || requests.size >= MAX_APPROVALS) return yield* unavailable();
      const deadline = now + APPROVAL_TTL_MS;
      requests.set(key, deadline);
      let approvalId: string | undefined;
      return yield* Effect.gen(function* () {
        yield* checkPrincipal(input.principal, input.reference !== undefined);
        const sequence = yield* threads
          .getThreadEventSequence(input.threadId)
          .pipe(Effect.mapError(() => stopped()));
        const request = yield* readRequest(input);
        if (request.item.secretStatus !== "pending")
          return yield* new SecretRequestError({ reason: "already_answered" });
        if (request.item.fields !== undefined)
          return yield* new SecretRequestError({ reason: "fields_mismatch" });
        const { reference, value } = input;
        const snapshot = yield* configurationSnapshot(reference, request);
        if (reference !== undefined) {
          const provider = configuredProvider(snapshot.settings, reference, request);
          const entry = provider === undefined ? undefined : drivers.get(provider.kind);
          const valid = yield* Effect.try({
            try: () =>
              value === undefined &&
              provider !== undefined &&
              entry !== undefined &&
              entry.driver.definition.isReference(reference.reference) &&
              Option.isSome(entry.decodeConfig(provider.config)),
            catch: () => unreadable(),
          });
          if (!valid) return yield* unreadable();
        } else if (!isDeliverable(value) || request.item.browserUse === undefined) {
          return yield* unreadable();
        } else if (!requesterEnabled(snapshot.settings, request)) {
          return yield* unavailable();
        }
        approvalId = yield* random.uuidV4();
        const grant: Grant = {
          input: {
            ...input,
            ...(reference === undefined ? {} : { reference: { ...reference } }),
            principal: { ...input.principal, scopes: [...input.principal.scopes] },
          },
          request,
          revision: snapshot.revision,
          ready: yield* Deferred.make<void, SecretRequestError>(),
          deadline,
          sequence,
          checkedSequence: sequence,
          cancelled: yield* Deferred.make<void>(),
          phase: "approving",
          invalid: false,
        };
        const id = approvalId;
        grants.set(id, grant);
        yield* watchApproval(id, grant, onLapse);
        yield* guarded(
          grant,
          validate(grant, ["pending"]).pipe(
            Effect.andThen(Effect.suspend(() => persist(id))),
            Effect.andThen(validate(grant, ["saved"])),
          ),
        );
        if (grant.invalid) return yield* refusal(grant);
        grant.phase = "ready";
        yield* Deferred.succeed(grant.ready, undefined);
      }).pipe(
        Effect.onError(() =>
          Effect.gen(function* () {
            const grant = approvalId === undefined ? undefined : grants.get(approvalId);
            if (grant !== undefined) {
              grant.invalid = true;
              yield* Deferred.fail(grant.ready, unavailable());
              yield* Deferred.succeed(grant.cancelled, undefined);
            }
            if (approvalId !== undefined) grants.delete(approvalId);
            if (requests.get(key) === deadline) requests.delete(key);
          }),
        ),
      );
    },
  );

  const readReference = Effect.fn("ApprovedSecretUse.readReference")(function* (
    grant: Grant,
    reference: SecretReference,
  ) {
    const snapshot = yield* configurationSnapshot(reference, grant.request);
    const provider = configuredProvider(snapshot.settings, reference, grant.request);
    const entry = provider === undefined ? undefined : drivers.get(provider.kind);
    if (entry === undefined || !configurationMatches(snapshot, grant)) return yield* unreadable();
    const decoded = yield* Effect.try({
      try: () => entry.decodeConfig(provider?.config),
      catch: () => unreadable(),
    });
    if (Option.isNone(decoded)) return yield* unreadable();
    const values = yield* Effect.suspend(() =>
      entry.driver.read(decoded.value, [reference.reference]),
    ).pipe(
      Effect.provideContext(driverContext),
      Effect.timeoutOption("45 seconds"),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        () => Effect.fail(unreadable()),
      ),
    );
    return Option.isSome(values) && values.value.length === 1 ? values.value[0] : undefined;
  });

  const deliver: ApprovedSecretUse["Service"]["deliver"] = Effect.fn("ApprovedSecretUse.deliver")(
    function* (input, sink) {
      const grant = grants.get(input.approvalId);
      const caller = input.caller;
      const destination = { ...input.destination };
      if (grant === undefined) {
        // Approvals live in memory, so a restart ends them while their card still says saved.
        if (input.onEnd !== undefined) yield* input.onEnd("revoked");
        return yield* unavailable();
      }
      if (
        grant.phase === "claimed" ||
        input.ref !== grant.input.ref ||
        input.projectId !== grant.request.projectId ||
        input.delivery !== (grant.request.item.delivery ?? "secretRef") ||
        caller === undefined ||
        caller.threadId !== grant.input.threadId ||
        caller.providerInstanceId !== grant.request.providerInstanceId ||
        // The caller presents its MCP credential, so compare it with the one its session was issued.
        caller.providerSessionId !==
          (yield* providerSessions.mcpCredentialFor({
            providerSessionId: grant.request.providerSessionId,
            threadId: grant.input.threadId,
          })) ||
        !isDestination(destination) ||
        (destination.kind === "secret-file"
          ? input.delivery !== "file" ||
            destination.threadId !== grant.input.threadId ||
            destination.turnItemId !== grant.input.turnItemId
          : input.delivery !== "secretRef" ||
            (destination.kind !== "browser-field" &&
              destination.projectId !== null &&
              destination.projectId !== grant.request.projectId)) ||
        // A card for a captured field pays out to that field only, and no other card pays out to one.
        encodeSnapshot(destination.kind === "browser-field" ? destination.binding : null) !==
          encodeSnapshot(grant.request.item.browserUse ?? null)
      )
        return yield* unavailable();
      // Recording "saved" can wake the requesting tool before approval's final live checks finish.
      // Only a correctly bound caller waits; approval failure refuses every waiter.
      if (grant.phase === "approving") yield* guarded(grant, Deferred.await(grant.ready));
      if (grants.get(input.approvalId) !== grant || grant.phase !== "ready")
        return yield* unavailable();
      // No asynchronous gap between checking readiness and the single-use claim.
      grant.phase = "claimed";
      return yield* guarded(
        grant,
        Effect.gen(function* () {
          yield* validate(grant, ["saved"]);
          const { reference } = grant.input;
          const value =
            reference === undefined ? grant.input.value : yield* readReference(grant, reference);
          if (!isDeliverable(value)) return yield* unreadable();
          yield* validate(grant, ["saved"]);
          const result = yield* sink(value, validate(grant, ["saved"]), destination);
          yield* validate(grant, ["saved"]);
          return result;
        }),
      ).pipe(
        Effect.onExit((exit) => {
          if (input.onEnd === undefined) return Effect.void;
          const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
          const expired = (error: unknown): boolean =>
            typeof error === "object" &&
            error !== null &&
            "_tag" in error &&
            error._tag === "SecretRequestError" &&
            "reason" in error &&
            error.reason === "ref_expired";
          const outcome = input.outcome?.() ?? (Exit.isSuccess(exit) ? "filled" : "refused");
          return input.onEnd(
            outcome !== "refused"
              ? outcome === "filled"
                ? "used"
                : "uncertain"
              : Option.isSome(failure) && expired(failure.value)
                ? "expired"
                : "revoked",
          );
        }),
        Effect.ensuring(
          Effect.suspend(() => {
            grant.invalid = true;
            grants.delete(input.approvalId);
            // Ends the watch, which still holds the grant and any typed value.
            return Deferred.succeed(grant.cancelled, undefined);
          }),
        ),
      );
    },
  );

  return ApprovedSecretUse.of({ approve, deliver });
});

export const layer = Layer.effect(ApprovedSecretUse, make);
