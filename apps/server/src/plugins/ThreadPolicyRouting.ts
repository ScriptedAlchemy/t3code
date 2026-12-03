import {
  ThreadPolicyRefusal,
  threadPolicyBindingOf,
  type OrchestrationV2AppThread,
  type ThreadId,
} from "@t3tools/contracts";
import type { FeatureThreadRoutingRequest } from "@t3tools/plugin-api/feature-thread-policy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DomainPlanner from "./DomainPlanner.ts";
import * as DomainStore from "./DomainStore.ts";
import * as ThreadPolicyPreparation from "./ThreadPolicyPreparation.ts";
import type * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";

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
    ) => Effect.Effect<DomainPlanner.CompiledDomainPlan, ThreadPolicyRefusal>;
  }
>()("t3/plugins/ThreadPolicyRouting") {}

const make = Effect.gen(function* () {
  const prepareDomain = yield* ThreadPolicyPreparation.make;
  const store = yield* DomainStore.DomainStore;

  const readRevisions = Effect.fn("ThreadPolicyRouting.readRevisions")((threadId: ThreadId) =>
    store.coreRevisions([threadId]).pipe(
      Effect.mapError(
        (error) =>
          new ThreadPolicyRefusal({
            threadId,
            reason: ThreadPolicyPreparation.mapDomainReason(error),
          }),
      ),
    ),
  );

  const prepare = Effect.fn("ThreadPolicyRouting.prepare")(function* (input: RoutingPreparation) {
    const { pin, thread, parent } = input;
    const refusal = (reason: ThreadPolicyRefusal["reason"]) =>
      new ThreadPolicyRefusal({ threadId: thread.id, reason });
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
    const { registration, scope, snapshot, isCurrent, getCoreRevisions, includePlanTargets } =
      yield* prepareDomain({
        pin,
        thread,
        domainId: routing.declaration.domainId,
        coreRevisions: input.coreRevisions,
      });
    if (!isCurrent()) return yield* refusal("unavailable");
    const decision = yield* routing
      .decide({
        phase: "after-message-plan",
        command: input.command,
        parent,
        snapshot,
        revisions: getCoreRevisions(),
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
    yield* includePlanTargets(decision.plan);
    const plan = yield* Effect.try({
      try: () =>
        DomainPlanner.compile({
          registration,
          snapshot,
          thread,
          coreRevisions: getCoreRevisions(),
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
        }),
      catch: () => refusal("invalid-decision"),
    });
    if (!isCurrent()) return yield* refusal("unavailable");
    return { ...plan, isCurrent };
  });

  return ThreadPolicyRouting.of({ readRevisions, prepare });
});

export const layer = Layer.effect(ThreadPolicyRouting, make);
