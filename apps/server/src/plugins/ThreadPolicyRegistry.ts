import { PluginOperationJson } from "@t3tools/contracts/plugins";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  ThreadPolicyBinding,
  ThreadPolicyContinuationHandler,
  ThreadPolicySummary,
  type ThreadPolicyDefaultSelection,
  type ThreadPolicyWorkOwner,
} from "@t3tools/contracts/threadPolicy";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import {
  FeatureThreadContinuationDecision,
  FeatureThreadContinuationInput,
  FeatureThreadDelegationDecision,
  FeatureThreadDelegationInput,
  FeatureThreadRoutingDecision,
  FeatureThreadRoutingInput,
  validateFeatureThreadKindImplementation,
  type FeatureThreadContinuationRequest,
  type FeatureThreadContinuationReadyDecision,
  type FeatureThreadDelegationRequest,
  type FeatureThreadRoutingRequest,
  type FeatureThreadKindDeclaration,
  type FeatureThreadKindImplementation,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

export interface ThreadPolicyPin {
  readonly binding: ThreadPolicyBinding;
  readonly releaseId: string;
  readonly generation: string;
  readonly supportsRelatedWork: boolean;
  readonly supportsRelatedWorkInterrupts: boolean;
  readonly supportsInitialRelatedWork: boolean;
  readonly supportsApprovals?: boolean;
  readonly supportsReplacementRouting?: boolean;
  readonly supportsContinuationApprovals?: boolean;
  readonly isCurrent: () => boolean;
  readonly routing?: {
    readonly declaration: Extract<
      FeatureThreadKindDeclaration["routing"],
      { readonly type: "plugin" }
    >;
    readonly decide: (
      request: FeatureThreadRoutingRequest,
    ) => Effect.Effect<FeatureThreadRoutingDecision, ThreadPolicyDecisionError>;
  };
  readonly continuation?: {
    readonly declaration: Extract<
      FeatureThreadKindDeclaration["continuation"],
      { readonly type: "plugin" }
    >;
    readonly decide: (
      request: FeatureThreadContinuationRequest,
    ) => Effect.Effect<FeatureThreadContinuationDecision, ThreadPolicyDecisionError>;
  };
  readonly delegation?: {
    readonly decide: (
      request: FeatureThreadDelegationRequest,
    ) => Effect.Effect<FeatureThreadDelegationDecision, ThreadPolicyDecisionError>;
  };
}

/** Structural ownership only; callers also fence the pin's current registration. */
export function threadPolicyPinMatchesWorkOwner(
  pin: ThreadPolicyPin,
  owner: ThreadPolicyWorkOwner,
): boolean {
  return (
    pin.supportsRelatedWork &&
    pin.binding.revision === owner.bindingRevision &&
    pin.binding.kind.pluginId === owner.pluginId &&
    pin.binding.kind.localId === owner.kindLocalId &&
    pin.binding.kind.contractVersion === owner.kindContractVersion &&
    (pin.routing?.declaration.domainId === owner.domainId ||
      pin.continuation?.declaration.domainId === owner.domainId)
  );
}

interface ThreadKindRegistration {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly generation: string;
  readonly implementation: FeatureThreadKindImplementation;
  readonly isCurrent: () => boolean;
}

interface ThreadKindDeclaration {
  readonly releaseId: string;
  readonly declaration: FeatureThreadKindDeclaration;
  readonly supportsRelatedWork: boolean;
  readonly supportsRelatedWorkInterrupts: boolean;
  readonly supportsInitialRelatedWork: boolean;
  readonly supportsApprovals: boolean;
  readonly supportsReplacementRouting: boolean;
  readonly supportsContinuationApprovals: boolean;
  readonly supportsRoutingSource: boolean;
}

export class ThreadPolicyResolutionError extends Schema.TaggedError<
  ThreadPolicyResolutionError,
  { readonly brand: unique symbol }
>()("ThreadPolicyResolutionError", {
  reason: Schema.Literals(["unavailable", "incompatible", "invalid-config", "stale"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "The selected thread policy is unavailable. Restore its plugin before sending another message.";
      case "incompatible":
        return "The selected thread policy requires a compatible plugin version.";
      case "invalid-config":
        return "The selected thread policy configuration is invalid.";
      case "stale":
        return "The selected thread policy changed. Retry the message with its current selection.";
    }
  }
}

/** A bound thread's policy refused a delegated task, or could not be asked. Nothing was created. */
export class ThreadPolicyDelegationRefusal extends Schema.TaggedError<ThreadPolicyDelegationRefusal>()(
  "ThreadPolicyDelegationRefusal",
  {
    policy: Schema.String,
    reason: Schema.Literals(["denied", "unavailable"]),
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "unavailable" && this.detail !== undefined)
      return `${this.detail} No task was created.`;
    return this.reason === "denied"
      ? `Thread policy ${this.policy} denied this delegated task: ${this.detail ?? "no reason given."} No task was created.`
      : `Thread policy ${this.policy} could not check this delegated task, so no task was created. Restore the policy's plugin, or ask the user how to proceed.`;
  }
}

export class ThreadPolicyRegistryError extends Schema.TaggedError<
  ThreadPolicyRegistryError,
  { readonly brand: unique symbol }
>()("ThreadPolicyRegistryError", {
  reason: Schema.Literals(["duplicate", "closed", "undeclared", "incompatible"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

class ThreadPolicyDecisionError extends Schema.TaggedError<
  ThreadPolicyDecisionError,
  { readonly brand: unique symbol }
>()("ThreadPolicyDecisionError", {
  reason: Schema.Literals(["unavailable", "invalid-input", "invalid-decision"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "The selected thread policy is unavailable.";
      case "invalid-input":
        return "The thread policy input is invalid.";
      case "invalid-decision":
        return "The selected thread policy returned an invalid decision.";
    }
  }
}

export class ThreadPolicyRegistry extends Context.Service<
  ThreadPolicyRegistry,
  {
    readonly configure: (
      selection: FeaturePluginSelection,
    ) => Effect.Effect<void, ThreadPolicyRegistryError>;
    readonly ready: Effect.Effect<void>;
    readonly finish: Effect.Effect<void>;
    readonly resolveDistributionDefault: Effect.Effect<
      ThreadPolicyPin,
      ThreadPolicyResolutionError
    >;
    readonly resolve: (
      binding: ThreadPolicyBinding,
    ) => Effect.Effect<ThreadPolicyPin, ThreadPolicyResolutionError>;
    readonly register: (
      input: ThreadKindRegistration,
    ) => Effect.Effect<void, ThreadPolicyRegistryError, Scope.Scope>;
  }
>()("t3/plugins/ThreadPolicyRegistry") {}

const keyOf = (pluginId: string, localId: string) => `${pluginId}\0${localId}`;
const bindingCodec = Schema.fromJsonString(ThreadPolicyBinding);
const encodeBinding = Schema.encodeSync(bindingCodec);
const decodeBinding = Schema.decodeSync(bindingCodec);
const decodeJson = Schema.decodeUnknownResult(PluginOperationJson);
const sameJson = Schema.toEquivalence(PluginOperationJson);
const routingInputCodec = Schema.fromJsonString(FeatureThreadRoutingInput);
const decodeRoutingInput = Schema.decodeUnknownResult(FeatureThreadRoutingInput, {
  onExcessProperty: "error",
});
const encodeRoutingInput = Schema.encodeResult(routingInputCodec);
const decodeRoutingInputJson = Schema.decodeResult(routingInputCodec);
const routingDecisionCodec = Schema.fromJsonString(FeatureThreadRoutingDecision);
const decodeRoutingDecision = Schema.decodeUnknownResult(FeatureThreadRoutingDecision, {
  onExcessProperty: "error",
});
const encodeRoutingDecision = Schema.encodeResult(routingDecisionCodec);
const decodeRoutingDecisionJson = Schema.decodeResult(routingDecisionCodec);
const continuationInputCodec = Schema.fromJsonString(FeatureThreadContinuationInput);
const decodeContinuationInput = Schema.decodeUnknownResult(FeatureThreadContinuationInput, {
  onExcessProperty: "error",
});
const encodeContinuationInput = Schema.encodeResult(continuationInputCodec);
const decodeContinuationInputJson = Schema.decodeResult(continuationInputCodec);
const continuationDecisionCodec = Schema.fromJsonString(FeatureThreadContinuationDecision);
const decodeContinuationDecision = Schema.decodeUnknownResult(FeatureThreadContinuationDecision, {
  onExcessProperty: "error",
});
const encodeContinuationDecision = Schema.encodeResult(continuationDecisionCodec);
const decodeContinuationDecisionJson = Schema.decodeResult(continuationDecisionCodec);
const delegationInputCodec = Schema.fromJsonString(FeatureThreadDelegationInput);
const decodeDelegationInput = Schema.decodeUnknownResult(FeatureThreadDelegationInput, {
  onExcessProperty: "error",
});
const encodeDelegationInput = Schema.encodeResult(delegationInputCodec);
const decodeDelegationInputJson = Schema.decodeResult(delegationInputCodec);
const delegationDecisionCodec = Schema.fromJsonString(FeatureThreadDelegationDecision);
const decodeDelegationDecision = Schema.decodeUnknownResult(FeatureThreadDelegationDecision, {
  onExcessProperty: "error",
});
const encodeDelegationDecision = Schema.encodeResult(delegationDecisionCodec);
const decodeDelegationDecisionJson = Schema.decodeResult(delegationDecisionCodec);
const sameSummary = Schema.toEquivalence(ThreadPolicySummary);
const sameContinuationHandler = Schema.toEquivalence(ThreadPolicyContinuationHandler);

const requestForRelease = (
  request: FeatureThreadRoutingRequest | FeatureThreadContinuationRequest,
  supportsRelatedWork: boolean,
  supportsRelatedWorkInterrupts: boolean,
  supportsInitialRelatedWork: boolean,
  supportsRoutingSource = false,
) => {
  let supportedRequest = request;
  if (request.phase === "after-message-plan" && !supportsRoutingSource) {
    const { source: _source, ...legacy } = request;
    supportedRequest = legacy;
  }
  const { relatedWork, ...legacyRequest } = supportedRequest;
  if (!supportsRelatedWork || relatedWork === undefined) return legacyRequest;
  const supportedWork = supportsInitialRelatedWork
    ? relatedWork
    : relatedWork.map((work) => ({
        ...work,
        executions: work.executions
          .filter((execution) => execution.origin !== "create")
          .map(({ origin: _origin, ...execution }) => execution),
      }));
  return {
    ...legacyRequest,
    relatedWork: supportsRelatedWorkInterrupts
      ? supportedWork
      : supportedWork.map((work) => ({
          ...work,
          executions: work.executions.map(({ active: _active, ...execution }) => execution),
        })),
  };
};

// A refusal carries no plan. Each control needs the release format that introduced it.
const requestsUnsupportedWork = (
  decision: FeatureThreadRoutingDecision | FeatureThreadContinuationReadyDecision,
  supportsRelatedWork: boolean,
  supportsRelatedWorkInterrupts: boolean,
  supportsInitialRelatedWork: boolean,
) =>
  decision.type !== "refused" &&
  decision.plan.intents.some(
    (intent) =>
      (!supportsRelatedWork &&
        (intent.type === "related-work.enqueue" || intent.type === "related-work.cancel")) ||
      (!supportsRelatedWorkInterrupts && intent.type === "related-work.interrupt") ||
      (!supportsInitialRelatedWork &&
        intent.type === "related-work.create" &&
        intent.initialExecutionKey !== undefined),
  );

const validRelatedWork = (
  input: Pick<FeatureThreadRoutingRequest, "relatedWork" | "revisions" | "snapshot">,
) => {
  const work = input.relatedWork;
  if (work === undefined) return true;
  return (
    new Set(work.map((entry) => entry.target.taskId)).size === work.length &&
    work.every(
      (entry) =>
        entry.target.childThreadId !== input.snapshot.scope.threadId &&
        input.revisions.some((revision) => revision.threadId === entry.target.childThreadId) &&
        new Set(entry.executions.map((execution) => execution.key)).size ===
          entry.executions.length &&
        new Set(entry.executions.map((execution) => execution.runId)).size ===
          entry.executions.length &&
        new Set(entry.executions.map((execution) => execution.messageId)).size ===
          entry.executions.length &&
        entry.executions.every(
          (execution) => execution.active === undefined || execution.status === "running",
        ),
    )
  );
};

function freezeJson(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const nested of Object.values(value)) freezeJson(nested);
  Object.freeze(value);
}

// Both policy decisions share one shape: guard, decode and validate the input, call the plugin's
// synchronous hook, decode its decision, re-guard, then freeze. Only the codecs, the input
// invariants and the hook differ, so they are passed in and stay visible at each call site.
const decidePolicy = Effect.fn("ThreadPolicyRegistry.decidePolicy")(function* <
  Input,
  Decision,
>(policy: {
  readonly isCurrent: () => boolean;
  readonly decodeInput: () => Result.Result<Input, unknown>;
  readonly isInputValid: (input: Input) => boolean;
  readonly callPlugin: (input: Input) => unknown;
  readonly decodeDecision: (output: unknown) => Result.Result<Decision, unknown>;
  readonly isDecisionValid?: (decision: Decision, input: Input) => boolean;
}) {
  if (!policy.isCurrent()) return yield* new ThreadPolicyDecisionError({ reason: "unavailable" });
  const input = yield* Effect.try({
    try: policy.decodeInput,
    catch: () => new ThreadPolicyDecisionError({ reason: "invalid-input" }),
  }).pipe(
    Effect.flatMap(Effect.fromResult),
    Effect.tapError((error) =>
      Effect.logDebug("Thread policy input rejected", { errorType: typeof error }),
    ),
    Effect.mapError(() => new ThreadPolicyDecisionError({ reason: "invalid-input" })),
  );
  if (!policy.isInputValid(input))
    return yield* new ThreadPolicyDecisionError({ reason: "invalid-input" });
  freezeJson(input);
  const decision = yield* Effect.try({
    try: () => policy.decodeDecision(policy.callPlugin(input)),
    catch: () => new ThreadPolicyDecisionError({ reason: "invalid-decision" }),
  }).pipe(
    Effect.flatMap(Effect.fromResult),
    Effect.tapError((error) =>
      Effect.logDebug("Thread policy decision rejected", { errorType: typeof error }),
    ),
    Effect.mapError(() => new ThreadPolicyDecisionError({ reason: "invalid-decision" })),
  );
  if (!policy.isCurrent()) return yield* new ThreadPolicyDecisionError({ reason: "unavailable" });
  if (policy.isDecisionValid?.(decision, input) === false)
    return yield* new ThreadPolicyDecisionError({ reason: "invalid-decision" });
  freezeJson(decision);
  return decision;
});

export const copyThreadKindDeclaration = (
  declaration: FeatureThreadKindDeclaration,
): FeatureThreadKindDeclaration =>
  Object.freeze({
    ...declaration,
    routing: Object.freeze({ ...declaration.routing }),
    continuation: Object.freeze({ ...declaration.continuation }),
    ...(declaration.delegation && { delegation: Object.freeze({ ...declaration.delegation }) }),
  });

const copyBinding = Effect.fn("ThreadPolicyRegistry.copyBinding")((binding: ThreadPolicyBinding) =>
  Effect.try({
    try: () => {
      const copy = decodeBinding(encodeBinding(binding));
      freezeJson(copy);
      return copy;
    },
    catch: () => new ThreadPolicyResolutionError({ reason: "invalid-config" }),
  }),
);

const resolveBuiltin = Effect.fn("ThreadPolicyRegistry.resolveBuiltin")(function* (
  input: ThreadPolicyBinding,
) {
  const binding = yield* copyBinding(input);
  const builtin = BUILTIN_CHAT_POLICY_BINDING;
  if (binding.kind.pluginId !== builtin.kind.pluginId)
    return yield* new ThreadPolicyResolutionError({ reason: "unavailable" });
  if (
    binding.kind.localId !== builtin.kind.localId ||
    binding.kind.contractVersion !== builtin.kind.contractVersion ||
    binding.configVersion !== builtin.configVersion
  )
    return yield* new ThreadPolicyResolutionError({ reason: "incompatible" });
  if (!sameJson(binding.config, builtin.config))
    return yield* new ThreadPolicyResolutionError({ reason: "invalid-config" });
  return Object.freeze({
    binding,
    releaseId: "builtin",
    generation: "builtin",
    supportsRelatedWork: false,
    supportsRelatedWorkInterrupts: false,
    supportsInitialRelatedWork: false,
    supportsApprovals: false,
    supportsReplacementRouting: false,
    supportsContinuationApprovals: false,
    isCurrent: () => true,
  });
});

const make = Effect.gen(function* () {
  const ready = yield* Deferred.make<void>();
  let configuration: {
    readonly declarations: ReadonlyMap<string, ThreadKindDeclaration>;
    readonly distributionDefault: ThreadPolicyBinding | undefined;
  } = { declarations: new Map(), distributionDefault: undefined };
  const registrations = new Map<string, ThreadKindRegistration>();
  const validators = new WeakMap<
    ThreadKindRegistration,
    {
      readonly decode: (input: unknown) => Result.Result<unknown, Schema.SchemaError>;
      readonly encode: (input: unknown) => Result.Result<unknown, Schema.SchemaError>;
    }
  >();

  const resolve = Effect.fn("ThreadPolicyRegistry.resolve")(function* (input: ThreadPolicyBinding) {
    if (input.kind.pluginId === BUILTIN_CHAT_POLICY_BINDING.kind.pluginId)
      return yield* resolveBuiltin(input);
    const binding = yield* copyBinding(input);
    yield* Deferred.await(ready);
    const key = keyOf(binding.kind.pluginId, binding.kind.localId);
    const declared = configuration.declarations.get(key);
    const registration = registrations.get(key);
    if (declared === undefined || registration === undefined || !registration.isCurrent())
      return yield* new ThreadPolicyResolutionError({ reason: "unavailable" });
    if (
      declared.declaration.contractVersion !== binding.kind.contractVersion ||
      declared.declaration.configVersion !== binding.configVersion
    )
      return yield* new ThreadPolicyResolutionError({ reason: "incompatible" });
    const validation = validators.get(registration)!;
    const normalized = yield* Effect.try({
      try: () =>
        validation
          .decode(binding.config)
          .pipe(Result.flatMap(validation.encode), Result.flatMap(decodeJson)),
      catch: () => new ThreadPolicyResolutionError({ reason: "invalid-config" }),
    }).pipe(
      Effect.flatMap(Effect.fromResult),
      Effect.tapError((error) =>
        Effect.logDebug("Thread policy configuration rejected", { errorTag: error._tag }),
      ),
      Effect.mapError(() => new ThreadPolicyResolutionError({ reason: "invalid-config" })),
    );
    if (!sameJson(normalized, binding.config))
      return yield* new ThreadPolicyResolutionError({ reason: "invalid-config" });
    if (!registration.isCurrent())
      return yield* new ThreadPolicyResolutionError({ reason: "unavailable" });
    const supportsRelatedWork = declared.supportsRelatedWork;
    const supportsRelatedWorkInterrupts = declared.supportsRelatedWorkInterrupts;
    const supportsInitialRelatedWork = declared.supportsInitialRelatedWork;
    const supportsApprovals = declared.supportsApprovals;
    const supportsContinuationApprovals = declared.supportsContinuationApprovals;
    const supportsRoutingSource = declared.supportsRoutingSource;
    const routingDeclaration = registration.implementation.declaration.routing;
    const routing =
      routingDeclaration.type === "builtin"
        ? undefined
        : Object.freeze({
            declaration: Object.freeze({ ...routingDeclaration }),
            decide: Effect.fn("ThreadPolicyRegistry.decideRouting")(
              (request: FeatureThreadRoutingRequest) =>
                decidePolicy({
                  isCurrent: registration.isCurrent,
                  decodeInput: () =>
                    decodeRoutingInput({
                      ...requestForRelease(
                        request,
                        supportsRelatedWork,
                        supportsRelatedWorkInterrupts,
                        supportsInitialRelatedWork,
                        supportsRoutingSource,
                      ),
                      binding,
                    }).pipe(
                      Result.flatMap(encodeRoutingInput),
                      Result.flatMap(decodeRoutingInputJson),
                    ),
                  isInputValid: (input) =>
                    (!supportsRoutingSource || input.source !== undefined) &&
                    input.parent.threadId === input.snapshot.scope.threadId &&
                    input.snapshot.pluginId === binding.kind.pluginId &&
                    input.snapshot.domainId === routingDeclaration.domainId &&
                    new Set(input.revisions.map((entry) => entry.threadId)).size ===
                      input.revisions.length &&
                    input.revisions.some((entry) => entry.threadId === input.parent.threadId) &&
                    !(supportsRelatedWork && input.relatedWork === undefined) &&
                    validRelatedWork(input),
                  callPlugin: (input) => {
                    const output: unknown = registration.implementation.routing!(input);
                    if (Predicate.isPromise(output)) {
                      void output.catch(() => undefined);
                      throw new Error("Thread routing decisions must be synchronous.");
                    }
                    return output;
                  },
                  decodeDecision: (output) =>
                    decodeRoutingDecision(output).pipe(
                      Result.flatMap(encodeRoutingDecision),
                      Result.flatMap(decodeRoutingDecisionJson),
                    ),
                  isDecisionValid: (decision) =>
                    (decision.type !== "needs-approval" || supportsApprovals) &&
                    (declared.supportsReplacementRouting ||
                      (decision.type !== "replace" &&
                        !(decision.type === "needs-approval" && decision.replacement))) &&
                    !requestsUnsupportedWork(
                      decision,
                      supportsRelatedWork,
                      supportsRelatedWorkInterrupts,
                      supportsInitialRelatedWork,
                    ),
                }),
            ),
          });
    const continuationDeclaration = registration.implementation.declaration.continuation;
    const continuation =
      continuationDeclaration.type === "builtin"
        ? undefined
        : Object.freeze({
            declaration: Object.freeze({ ...continuationDeclaration }),
            decide: Effect.fn("ThreadPolicyRegistry.decideContinuation")(
              (request: FeatureThreadContinuationRequest) =>
                decidePolicy({
                  isCurrent: registration.isCurrent,
                  decodeInput: () =>
                    decodeContinuationInput({
                      ...requestForRelease(
                        request,
                        supportsRelatedWork,
                        supportsRelatedWorkInterrupts,
                        supportsInitialRelatedWork,
                      ),
                      binding,
                    }).pipe(
                      Result.flatMap(encodeContinuationInput),
                      Result.flatMap(decodeContinuationInputJson),
                    ),
                  isInputValid: (input) => {
                    const { observation } = input;
                    return (
                      observation.threadId === input.snapshot.scope.threadId &&
                      input.snapshot.pluginId === binding.kind.pluginId &&
                      input.snapshot.domainId === continuationDeclaration.domainId &&
                      sameSummary(observation.lineage.binding, binding) &&
                      sameContinuationHandler(
                        observation.lineage.handler,
                        continuationDeclaration,
                      ) &&
                      input.logicalTime === observation.occurredAt &&
                      new Set(input.revisions.map((entry) => entry.threadId)).size ===
                        input.revisions.length &&
                      input.revisions.some((entry) => entry.threadId === observation.threadId) &&
                      !(supportsRelatedWork && input.relatedWork === undefined) &&
                      validRelatedWork(input)
                    );
                  },
                  callPlugin: (input) => {
                    const output: unknown = registration.implementation.continuation!(input);
                    if (Predicate.isPromise(output)) {
                      void output.catch(() => undefined);
                      throw new Error("Thread continuation decisions must be synchronous.");
                    }
                    return output;
                  },
                  decodeDecision: (output) =>
                    decodeContinuationDecision(output).pipe(
                      Result.flatMap(encodeContinuationDecision),
                      Result.flatMap(decodeContinuationDecisionJson),
                    ),
                  isDecisionValid: (decision, input) => {
                    if (decision.type === "needs-approval" && !supportsContinuationApprovals)
                      return false;
                    const ready = decision.type === "needs-approval" ? decision.decision : decision;
                    return (
                      !requestsUnsupportedWork(
                        ready,
                        supportsRelatedWork,
                        supportsRelatedWorkInterrupts,
                        supportsInitialRelatedWork,
                      ) &&
                      !(
                        ready.type === "continue" &&
                        input.observation.lineage.depth >=
                          Math.min(
                            input.observation.lineage.maxContinuations,
                            continuationDeclaration.maxContinuations,
                          )
                      )
                    );
                  },
                }),
            ),
          });
    const delegation =
      registration.implementation.declaration.delegation === undefined
        ? undefined
        : Object.freeze({
            decide: Effect.fn("ThreadPolicyRegistry.decideDelegation")(
              (request: FeatureThreadDelegationRequest) =>
                decidePolicy({
                  isCurrent: registration.isCurrent,
                  decodeInput: () =>
                    decodeDelegationInput({ ...request, binding }).pipe(
                      Result.flatMap(encodeDelegationInput),
                      Result.flatMap(decodeDelegationInputJson),
                    ),
                  isInputValid: () => true,
                  callPlugin: (input) => {
                    const output: unknown = registration.implementation.delegation!(input);
                    if (Predicate.isPromise(output)) {
                      void output.catch(() => undefined);
                      throw new Error("Thread delegation decisions must be synchronous.");
                    }
                    return output;
                  },
                  decodeDecision: (output) =>
                    decodeDelegationDecision(output).pipe(
                      Result.flatMap(encodeDelegationDecision),
                      Result.flatMap(decodeDelegationDecisionJson),
                    ),
                }),
            ),
          });
    return Object.freeze({
      binding,
      releaseId: registration.releaseId,
      generation: registration.generation,
      supportsRelatedWork,
      supportsRelatedWorkInterrupts,
      supportsInitialRelatedWork,
      supportsApprovals,
      supportsReplacementRouting: declared.supportsReplacementRouting,
      supportsContinuationApprovals,
      isCurrent: registration.isCurrent,
      ...(routing === undefined ? {} : { routing }),
      ...(continuation === undefined ? {} : { continuation }),
      ...(delegation === undefined ? {} : { delegation }),
    });
  });

  return ThreadPolicyRegistry.of({
    configure: Effect.fn("ThreadPolicyRegistry.configure")(function* (selection) {
      // The manifest was checked when it was decoded. This host may since have set the default's
      // release aside, which refuses inherited threads instead of stopping every plugin.
      const nextDefault =
        selection.defaultThreadPolicySelection === undefined
          ? undefined
          : yield* copyBinding({ ...selection.defaultThreadPolicySelection, revision: 1 }).pipe(
              Effect.tapError((error) =>
                Effect.logDebug("Incompatible thread policy selection", {
                  errorType: error instanceof Error ? error.name : typeof error,
                }),
              ),
              Effect.mapError(() => new ThreadPolicyRegistryError({ reason: "incompatible" })),
            );
      const selected = new Map<string, ThreadKindDeclaration>();
      for (const { enabled, release } of selection.plugins) {
        if (!enabled) continue;
        for (const declaration of release.threadKinds ?? []) {
          const key = keyOf(release.pluginId, declaration.localId);
          if (release.pluginId === BUILTIN_CHAT_POLICY_BINDING.kind.pluginId || selected.has(key))
            return yield* new ThreadPolicyRegistryError({ reason: "duplicate" });
          selected.set(
            key,
            Object.freeze({
              releaseId: release.releaseId,
              supportsRelatedWork: release.format >= 10,
              supportsRelatedWorkInterrupts: release.format >= 11,
              supportsInitialRelatedWork: release.format >= 12,
              supportsApprovals: release.format >= 13,
              supportsContinuationApprovals: release.format >= 14,
              supportsRoutingSource: release.format >= 15,
              supportsReplacementRouting: release.format >= 21,
              declaration: copyThreadKindDeclaration(declaration),
            }),
          );
        }
      }
      configuration = { declarations: selected, distributionDefault: nextDefault };
    }),
    ready: Deferred.await(ready),
    finish: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
    resolve,
    resolveDistributionDefault: Deferred.await(ready).pipe(
      Effect.flatMap(() => {
        const { distributionDefault } = configuration;
        return distributionDefault === undefined
          ? Effect.fail(new ThreadPolicyResolutionError({ reason: "unavailable" }))
          : resolve(distributionDefault);
      }),
    ),
    register: Effect.fn("ThreadPolicyRegistry.register")(function* (input) {
      const scope = yield* Effect.scope;
      const key = keyOf(input.pluginId, input.implementation.declaration.localId);
      const declared = configuration.declarations.get(key);
      if (declared === undefined || declared.releaseId !== input.releaseId)
        return yield* new ThreadPolicyRegistryError({ reason: "undeclared" });
      const implementation = yield* Effect.try({
        try: () =>
          validateFeatureThreadKindImplementation(input.implementation, declared.declaration),
        catch: (cause) => new ThreadPolicyRegistryError({ reason: "incompatible", cause }),
      });
      let live = true;
      const registration: ThreadKindRegistration = Object.freeze({
        ...input,
        implementation: Object.freeze({ ...implementation, declaration: declared.declaration }),
        isCurrent: () =>
          live &&
          input.isCurrent() &&
          configuration.declarations.get(key) === declared &&
          registrations.get(key) === registration,
      });
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          live = false;
          if (registrations.get(key) === registration) registrations.delete(key);
        }),
      );
      if (!live) return yield* new ThreadPolicyRegistryError({ reason: "closed" });
      if (registrations.has(key))
        return yield* new ThreadPolicyRegistryError({ reason: "duplicate" });
      validators.set(registration, {
        decode: Schema.decodeUnknownResult(implementation.config),
        encode: Schema.encodeResult(implementation.config),
      });
      registrations.set(key, registration);
    }),
  });
});

export const layer = Layer.effect(ThreadPolicyRegistry, make);

/** Without a registry (tests, CLI tools), only built-in chat resolves. */
export const resolveThreadPolicy = Effect.fn("ThreadPolicyRegistry.resolveThreadPolicy")(function* (
  binding: ThreadPolicyBinding,
  registry?: ThreadPolicyRegistry["Service"],
) {
  if (registry !== undefined) return yield* registry.resolve(binding);
  const available = yield* Effect.serviceOption(ThreadPolicyRegistry);
  if (Option.isSome(available)) return yield* available.value.resolve(binding);
  return yield* resolveBuiltin(binding);
});

/** Resolves a settings default at thread creation: `null` is built-in chat. */
export const resolveThreadPolicyDefault = Effect.fn(
  "ThreadPolicyRegistry.resolveThreadPolicyDefault",
)(function* (selection: ThreadPolicyDefaultSelection, registry?: ThreadPolicyRegistry["Service"]) {
  if (selection !== "distribution")
    return yield* resolveThreadPolicy(
      { ...(selection ?? BUILTIN_CHAT_POLICY_BINDING), revision: 1 },
      registry,
    );
  const available =
    registry ?? Option.getOrUndefined(yield* Effect.serviceOption(ThreadPolicyRegistry));
  if (available === undefined)
    return yield* new ThreadPolicyResolutionError({ reason: "unavailable" });
  return yield* available.resolveDistributionDefault;
});

/** A policy without a delegation hook admits everything; any failure to ask it refuses. */
export const admitThreadPolicyDelegation = Effect.fn("ThreadPolicyRegistry.admitDelegation")(
  function* <E>(
    pin: Effect.Effect<ThreadPolicyPin, E>,
    /** Names the policy when it cannot be resolved. */
    policy: string,
    request: FeatureThreadDelegationRequest,
  ) {
    const resolved = yield* pin.pipe(
      Effect.mapError(
        (cause) => new ThreadPolicyDelegationRefusal({ policy, reason: "unavailable", cause }),
      ),
    );
    if (resolved.delegation === undefined) return;
    const label = `${resolved.binding.kind.pluginId}/${resolved.binding.kind.localId}`;
    const decision = yield* resolved.delegation
      .decide(request)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ThreadPolicyDelegationRefusal({ policy: label, reason: "unavailable", cause }),
        ),
      );
    if (decision.type === "deny")
      return yield* new ThreadPolicyDelegationRefusal({
        policy: label,
        reason: "denied",
        detail: decision.reason,
      });
  },
);

export const optionalThreadPolicyRegistry = Effect.serviceOption(ThreadPolicyRegistry).pipe(
  Effect.map(Option.getOrUndefined),
);
