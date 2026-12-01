import {
  ThreadPolicyRefusal,
  threadPolicyBindingOf,
  type OrchestrationV2AppThread,
  type ThreadId,
} from "@t3tools/contracts";
import type { FeatureThreadRoutingRequest } from "@t3tools/plugin-api/feature-thread-policy";
import type { FeatureDomainImplementation } from "@t3tools/plugin-api/feature-domain";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DomainPlanner from "./DomainPlanner.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import {
  prepareRelatedWorkOperations,
  type PreparedRelatedWorkOperation,
} from "./ThreadPolicyPlanner.ts";
import { captureRelatedWork } from "./ThreadPolicyRelatedWork.ts";
import type * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";

export type PreparedRouting = DomainPlanner.CompiledDomainPlan & {
  readonly relatedWorkOperations: ReadonlyArray<PreparedRelatedWorkOperation>;
};

interface RoutingPreparation {
  readonly pin: ThreadPolicyRegistry.ThreadPolicyPin;
  readonly thread: OrchestrationV2AppThread;
  readonly command: FeatureThreadRoutingRequest["command"];
  readonly parent: FeatureThreadRoutingRequest["parent"];
  readonly logicalTime: string;
  readonly coreRevisions: ReadonlyArray<DomainStore.CoreRevision>;
}

export class ThreadPolicyRouting extends Context.Service<
  ThreadPolicyRouting,
  {
    readonly readRevisions: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<DomainStore.CoreRevision>, ThreadPolicyRefusal>;
    readonly prepare: (
      input: RoutingPreparation,
    ) => Effect.Effect<PreparedRouting, ThreadPolicyRefusal>;
  }
>()("t3/plugins/ThreadPolicyRouting") {}

const mapDomainReason = (error: DomainStore.DomainError): ThreadPolicyRefusal["reason"] => {
  switch (error.reason) {
    case "conflict":
    case "stale":
      return "stale-decision";
    case "incompatible":
      return "incompatible";
    case "invalid-input":
    case "invalid-scope":
    case "command-conflict":
      return "invalid-decision";
    case "refused":
      return "refused";
    default:
      return "unavailable";
  }
};

const compileStateValidator = (domain: FeatureDomainImplementation) =>
  Schema.decodeUnknownResult(domain.state);
const stateValidators = new WeakMap<
  FeatureDomainImplementation,
  ReturnType<typeof compileStateValidator>
>();
const stateValidatorFor = (domain: FeatureDomainImplementation) => {
  const existing = stateValidators.get(domain);
  if (existing !== undefined) return existing;
  const compiled = compileStateValidator(domain);
  stateValidators.set(domain, compiled);
  return compiled;
};
const isThreadPolicyRefusal = Schema.is(ThreadPolicyRefusal);

const make = Effect.gen(function* () {
  const registry = yield* DomainRegistry.DomainRegistry;
  const store = yield* DomainStore.DomainStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;

  const readRevisions = Effect.fn("ThreadPolicyRouting.readRevisions")((threadId: ThreadId) =>
    store
      .coreRevisions([threadId])
      .pipe(
        Effect.mapError(
          (error) => new ThreadPolicyRefusal({ threadId, reason: mapDomainReason(error) }),
        ),
      ),
  );

  const prepare = Effect.fn("ThreadPolicyRouting.prepare")(function* (input: RoutingPreparation) {
    const { pin, thread, parent } = input;
    const refusal = (reason: ThreadPolicyRefusal["reason"]) =>
      new ThreadPolicyRefusal({ threadId: thread.id, reason });
    const domainFailure = (error: DomainStore.DomainError) => refusal(mapDomainReason(error));
    const routing = pin.routing;
    if (routing === undefined || !pin.isCurrent()) return yield* refusal("unavailable");
    if (
      thread.projectId === null ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      parent.threadId !== thread.id ||
      !input.coreRevisions.some((entry) => entry.threadId === thread.id)
    ) {
      return yield* refusal("invalid-decision");
    }
    if (
      DomainPlanner.canonicalJson(threadPolicyBindingOf(thread)) !==
      DomainPlanner.canonicalJson(pin.binding)
    ) {
      return yield* refusal("stale-binding");
    }
    const registration = registry.get(pin.binding.kind.pluginId, routing.declaration.domainId);
    if (registration === undefined) return yield* refusal("unavailable");
    if (registration.releaseId !== pin.releaseId || registration.generation !== pin.generation)
      return yield* refusal("incompatible");
    const isCurrent = () => pin.isCurrent() && registration.isCurrent();
    const scope = { environmentId, projectId: thread.projectId, threadId: thread.id };
    yield* store
      .install(registration.pluginId, registration.domain.declaration)
      .pipe(Effect.mapError(domainFailure));
    const snapshot = yield* store
      .snapshot(
        { pluginId: registration.pluginId, domainId: routing.declaration.domainId, scope },
        registration.domain,
      )
      .pipe(Effect.mapError(domainFailure));
    const state = yield* Effect.try({
      try: () => stateValidatorFor(registration.domain)(snapshot.state),
      catch: () => refusal("incompatible"),
    });
    if (Result.isFailure(state)) return yield* refusal("incompatible");

    // Revisions precede the corresponding reads; a later write cannot make an old plan look fresh.
    const revisions = new Map(input.coreRevisions.map((entry) => [entry.threadId, entry]));
    const includeTargets = Effect.fn("ThreadPolicyRouting.includeTargets")(function* (
      targets: ReadonlyArray<ThreadId>,
    ) {
      const ids = [...new Set(targets)];
      if (new Set([...revisions.keys(), ...ids]).size > 32)
        return yield* refusal("invalid-decision");
      const additional = yield* store
        .coreRevisions(ids.filter((id) => !revisions.has(id)))
        .pipe(Effect.mapError(domainFailure));
      for (const entry of additional) revisions.set(entry.threadId, entry);
      for (const id of ids) {
        if (id === thread.id) return yield* refusal("invalid-decision");
        const target = yield* projections
          .findThread(id)
          .pipe(Effect.mapError(() => refusal("unavailable")));
        if (target === null || target.deletedAt !== null || target.projectId !== scope.projectId)
          return yield* refusal("invalid-decision");
      }
    });
    yield* includeTargets(snapshot.relations.map((relation) => relation.targetThreadId));
    const captured = pin.supportsRelatedWork
      ? yield* captureRelatedWork({
          thread,
          binding: pin.binding,
          domainId: routing.declaration.domainId,
          coreRevisions: [...revisions.values()],
          supportsRelatedWorkInterrupts: pin.supportsRelatedWorkInterrupts,
          supportsInitialRelatedWork: pin.supportsInitialRelatedWork,
        }).pipe(
          Effect.provideService(DomainStore.DomainStore, store),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        )
      : undefined;
    for (const entry of captured?.coreRevisions ?? []) revisions.set(entry.threadId, entry);
    if (!isCurrent()) return yield* refusal("unavailable");
    const decision = yield* routing
      .decide({
        phase: "after-message-plan",
        command: input.command,
        parent,
        snapshot,
        ...(captured === undefined ? {} : { relatedWork: captured.relatedWork }),
        revisions: [...revisions.values()],
        logicalTime: input.logicalTime,
        allocatedIds: DomainPlanner.allocateIds(
          DomainPlanner.stableId(
            registration.pluginId,
            routing.declaration.domainId,
            input.command.commandId,
            "thread-routing",
          ),
        ),
      })
      .pipe(
        Effect.mapError((error) =>
          refusal(error.reason === "unavailable" ? "unavailable" : "invalid-decision"),
        ),
      );
    if (decision.type === "refused") return yield* refusal("refused");
    yield* includeTargets(
      decision.plan.intents.flatMap((intent) =>
        intent.type === "relation.put" ? [intent.targetThreadId] : [],
      ),
    );
    const plan = yield* Effect.try({
      try: () =>
        DomainPlanner.compile({
          registration,
          snapshot,
          thread,
          coreRevisions: [...revisions.values()],
          commandId: input.command.commandId,
          commandName: `thread-routing/${routing.declaration.localId}`,
          commandVersion: routing.declaration.contractVersion,
          fingerprint: DomainPlanner.canonicalJson({
            phase: "after-message-plan",
            binding: pin.binding,
            command: input.command,
            parent,
            scope,
          }),
          logicalTime: input.logicalTime,
          plan: decision.plan,
          allowRelatedWork: true,
          allowRelatedWorkControls: pin.supportsRelatedWork,
        }),
      catch: () => refusal("invalid-decision"),
    });
    const relatedWorkOperations = yield* Effect.try({
      try: () =>
        prepareRelatedWorkOperations({
          binding: pin.binding,
          domainId: routing.declaration.domainId,
          threadId: thread.id,
          commandId: input.command.commandId,
          intents: plan.write.plan.intents,
          relatedWork: captured?.relatedWork ?? [],
          supportsRelatedWork: pin.supportsRelatedWork,
          supportsRelatedWorkInterrupts: pin.supportsRelatedWorkInterrupts,
          supportsInitialRelatedWork: pin.supportsInitialRelatedWork,
        }),
      catch: (error) => (isThreadPolicyRefusal(error) ? error : refusal("invalid-decision")),
    });
    if (!isCurrent()) return yield* refusal("unavailable");
    return { ...plan, isCurrent, relatedWorkOperations };
  });

  return ThreadPolicyRouting.of({ readRevisions, prepare });
});

export const layer = Layer.effect(ThreadPolicyRouting, make);
