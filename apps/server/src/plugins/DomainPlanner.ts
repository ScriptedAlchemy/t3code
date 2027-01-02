import {
  CommandId,
  EventId,
  type ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import {
  PluginOperationJson,
  type PluginInvocationScope,
  type PluginOperationScope,
} from "@t3tools/contracts/plugins";
import {
  FeatureDomainPlan,
  FeatureDomainSnapshot,
  FeatureEnvironmentPlan,
  FeatureProjectPlan,
  type FeatureDomainImplementation,
  type FeatureTaskClaim,
} from "@t3tools/plugin-api/feature-domain";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import type * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import { pluginWakeIdentity } from "../orchestration-v2/pluginWake.ts";
import { canonicalJson, isStableId, stableId } from "./canonicalIdentity.ts";
import type * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import type { ProjectStorageBinding } from "./FeatureProjectStorageStore.ts";

export { canonicalJson, isStableId, stableId };
export const workerCheckout = (fence: DomainStore.CommandScopeFence) =>
  stableId("worker-checkout", canonicalJson({ ...fence, threadRevision: 0 }));
export const allocateIds = (seed: string): ReadonlyArray<string> =>
  Object.freeze(Array.from({ length: 96 }, (_, index) => stableId(seed, String(index))));

function freezeValue(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== "object") return;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const nested of Object.values(value)) freezeValue(nested, seen);
  Object.freeze(value);
}

const snapshotCodec = Schema.fromJsonString(FeatureDomainSnapshot);
const encodeSnapshot = Schema.encodeSync(snapshotCodec);
const decodeSnapshot = Schema.decodeSync(snapshotCodec);
// A plan that names a write any other way must fail, or the command would report a save it never made.
const decodeUnknownEnvironmentPlan = Schema.decodeUnknownSync(FeatureEnvironmentPlan, {
  onExcessProperty: "error",
});
const decodeUnknownPlan = Schema.decodeUnknownSync(FeatureDomainPlan);
const decodeUnknownProjectPlan = Schema.decodeUnknownSync(FeatureProjectPlan);
const inputCodec = Schema.fromJsonString(PluginOperationJson);
const encodeInput = Schema.encodeSync(inputCodec);
const decodeInput = Schema.decodeSync(inputCodec);
const compileValidators = (domain: FeatureDomainImplementation) => ({
  state: Schema.decodeSync(domain.state),
  events: new Map(
    domain.events.map((event) => [
      `${event.localId}\0${event.version}`,
      Schema.decodeSync(event.payload),
    ]),
  ),
  tasks: new Map(
    domain.tasks.map((task) => [
      `${task.localId}\0${task.version}`,
      Schema.decodeSync(task.payload),
    ]),
  ),
});
const validators = new WeakMap<FeatureDomainImplementation, ReturnType<typeof compileValidators>>();
const validatorsFor = (domain: FeatureDomainImplementation) => {
  const current = validators.get(domain);
  if (current !== undefined) return current;
  const compiled = compileValidators(domain);
  validators.set(domain, compiled);
  return compiled;
};

export function freezeSnapshot(snapshot: FeatureDomainSnapshot): FeatureDomainSnapshot {
  const copy = decodeSnapshot(encodeSnapshot(snapshot));
  freezeValue(copy);
  return copy;
}

export function copyPlan(input: unknown): FeatureDomainPlan {
  const plan = structuredClone(decodeUnknownPlan(input));
  freezeValue(plan);
  return plan;
}

export function copyProjectPlan(input: unknown): FeatureProjectPlan {
  const plan = structuredClone(decodeUnknownProjectPlan(input));
  freezeValue(plan);
  return plan;
}

export function copyEnvironmentPlan(input: unknown): FeatureProjectPlan {
  const { result, writes } = structuredClone(decodeUnknownEnvironmentPlan(input));
  const plan = { result, ...(writes && { projectWrites: writes }) };
  freezeValue(plan);
  return plan;
}

export function copyCommandInput(
  input: typeof PluginOperationJson.Type,
): typeof PluginOperationJson.Type {
  const copy = decodeInput(encodeInput(input));
  freezeValue(copy);
  return copy;
}

/** Transformed values are decoded afresh on retries; ordinary data is immutable within a decision. */
export function freezeDecodedInput<Input>(input: Input): Input {
  freezeValue(input);
  return input;
}

export type ThreadlessScope = Extract<
  PluginInvocationScope,
  { readonly type: "project" | "environment" }
>;

/** A thread's plan unless the scope says otherwise. */
export interface CompiledDomainPlan<Scope extends PluginInvocationScope = PluginOperationScope> {
  readonly write: DomainStore.DomainWrite & { readonly scope: Scope };
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  readonly isCurrent: () => boolean;
  readonly taskClaim?: FeatureTaskClaim;
  readonly projectWrites?: ReturnType<ProjectStorageBinding["compileWrites"]>;
}

export interface DomainPlanInput {
  readonly lookupDomain?: DomainRegistry.DomainRegistry["Service"]["get"];
  readonly registration: DomainRegistry.PinnedDomainRegistration;
  readonly snapshot: FeatureDomainSnapshot;
  readonly thread: OrchestrationV2AppThread;
  readonly coreRevisions: ReadonlyArray<DomainStore.CoreRevision>;
  readonly projectStorageRevisions?: ReadonlyArray<DomainStore.ProjectStorageRevision>;
  readonly commandScopeFence?: DomainStore.CommandScopeFence;
  readonly commandId: string;
  readonly commandName: string;
  readonly commandVersion: string;
  readonly fingerprint: string;
  readonly logicalTime: string;
  readonly plan: FeatureDomainPlan;
  readonly sessionId?: string;
  /** A signed-in person sent this command through a T3 client. */
  readonly requestedByPerson?: boolean | undefined;
  readonly taskClaim?: FeatureTaskClaim;
  readonly allowThreadAdvance?: boolean;
  readonly allowRelatedWork?: boolean;
  readonly allowRelatedWorkControls?: boolean;
}

/** Checks each erasure against the writes it belongs to and finds the derived states to reset. */
function compileErasures(
  input: Pick<DomainPlanInput, "lookupDomain" | "registration" | "sessionId" | "taskClaim"> & {
    readonly plan: Pick<FeatureDomainPlan, "intents">;
    readonly domainId: string;
  },
  writes: NonNullable<FeatureDomainPlan["projectWrites"]> | ReadonlyArray<never>,
) {
  const { plan, registration, domainId } = input;
  const resets: DomainStore.DerivedStateReset[] = [];
  const targets: DomainRegistry.PinnedDomainRegistration[] = [];
  for (const intent of plan.intents) {
    if (
      intent.type !== "receipt.erase" &&
      intent.type !== "context-source.erase" &&
      intent.type !== "derived-state.erase"
    )
      continue;
    if (intent.type === "derived-state.erase") {
      const target = input.lookupDomain?.(registration.pluginId, intent.domainId);
      const source = target?.domain.projectDerivation;
      if (
        !target ||
        target.generation !== registration.generation ||
        target.releaseId !== registration.releaseId ||
        intent.domainId === domainId ||
        source?.collectionId !== intent.collectionId ||
        !plan.intents.some(
          (entry) =>
            entry.type === "receipt.erase" &&
            entry.collectionId === intent.collectionId &&
            entry.revision === intent.revision,
        ) ||
        !writes.some(
          (write) =>
            write.collectionId === intent.collectionId &&
            write.changes.some((change) => change.type === "delete"),
        )
      ) {
        throw new Error("Derived state requires a matching source deletion and registered target.");
      }
      targets.push(target);
      resets.push({
        domainId: intent.domainId,
        revisionPath: source.revisionPath,
        revision: intent.revision,
        stateVersion: target.domain.declaration.stateVersion,
        initialState: target.domain.initialState,
      });
    }
    if (input.sessionId === undefined || input.taskClaim !== undefined)
      throw new Error("Erasure requires a user command.");
    if (
      intent.type === "receipt.erase" &&
      !writes.some(
        (write) =>
          write.collectionId === intent.collectionId && intent.revision <= write.expectedRevision,
      )
    )
      throw new Error("Receipt erasure requires a write to an already committed revision.");
  }
  return { resets, targets };
}

/**
 * The wakes of a plan, saved in its commit. One thread gets one wake per key: the commit leaves out
 * an effect it already holds.
 */
function compileWakes(
  input: Pick<
    DomainPlanInput,
    "registration" | "commandId" | "logicalTime" | "sessionId" | "taskClaim"
  > & {
    readonly intents: FeatureDomainPlan["intents"];
    readonly projectId: ProjectId;
    readonly requestedByPerson?: boolean | undefined;
  },
): ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2> {
  const { pluginId, wakesThreads } = input.registration;
  return input.intents.flatMap((intent) => {
    if (intent.type !== "thread.wake") return [];
    if (!wakesThreads) throw new Error("Waking a thread requires the release to declare it.");
    if (input.sessionId === undefined && input.taskClaim === undefined)
      throw new Error("Only a command or a task can wake a thread.");
    const id = stableId("thread-wake", ...pluginWakeIdentity(pluginId, intent));
    return [
      {
        id,
        commandId: CommandId.make(input.commandId),
        threadId: ThreadId.make(`plugin-wake:${id}`),
        request: {
          type: "plugin.wake" as const,
          threadId: intent.threadId,
          projectId: input.projectId,
          pluginId,
          summary: intent.summary,
          text: intent.text,
          requestedAt: input.logicalTime,
          ...(input.requestedByPerson ? { requestedByPerson: true as const } : {}),
        },
      },
    ];
  });
}

export function compile(input: DomainPlanInput): CompiledDomainPlan {
  const { plan, registration, snapshot } = input;
  if (
    plan.intents.some((intent) =>
      intent.type === "related-work.create"
        ? input.allowRelatedWork !== true
        : intent.type.startsWith("related-work.") && input.allowRelatedWorkControls !== true,
    )
  ) {
    throw new Error("Related work requires a host thread-policy planner.");
  }
  const writes = plan.projectWrites ?? [];
  if (
    plan.enqueueOnly &&
    (input.sessionId === undefined ||
      input.taskClaim !== undefined ||
      plan.jobs.length === 0 ||
      plan.events.length > 0 ||
      plan.intents.length > 0 ||
      writes.length > 0 ||
      canonicalJson(plan.state) !== canonicalJson(snapshot.state))
  )
    throw new Error(
      "Only a thread command with jobs and no other changes can enqueue without advancing the revision.",
    );
  if (
    writes.length > 0 &&
    (registration.projectStorage === undefined ||
      (input.sessionId === undefined && input.taskClaim === undefined))
  )
    throw new Error("Project collection writes require a host command or task commit boundary.");
  const { resets, targets } = compileErasures({ ...input, domainId: snapshot.domainId }, writes);
  const projectWrites =
    writes.length === 0
      ? undefined
      : registration.projectStorage!.compileWrites(writes, {
          scope: snapshot.scope,
          commandId: input.commandId,
          source:
            input.taskClaim === undefined
              ? { type: "command", sessionId: input.sessionId!, domainId: snapshot.domainId }
              : { type: "task", taskId: input.taskClaim.taskId },
          isCurrent: registration.isCurrent,
        });
  const implementation = registration.domain;
  const validate = validatorsFor(implementation);
  validate.state(plan.state);
  for (const event of plan.events) {
    const decode = validate.events.get(`${event.localId}\0${event.version}`);
    if (!decode) throw new Error("A domain plan contains an undeclared event.");
    decode(event.payload);
  }
  const jobKeys = new Set<string>();
  const effects = plan.jobs.map((task): EffectOutbox.PendingOrchestrationEffectV2 => {
    const decode = validate.tasks.get(`${task.localId}\0${task.version}`);
    if (!decode || jobKeys.has(task.key)) {
      throw new Error("A domain plan contains an undeclared or duplicate task.");
    }
    jobKeys.add(task.key);
    decode(task.payload);
    const policy = implementation.declaration.tasks.find(
      (candidate) => candidate.localId === task.localId && candidate.version === task.version,
    )!;
    if ((task.coalescingKey !== undefined) !== (policy.coalescing === "latest"))
      throw new Error("A task's coalescing key must match its declared scheduling policy.");
    if ((task.cancellationRoot !== undefined) !== (policy.cancellation === "root"))
      throw new Error("A task's cancellation root must match its declared cancellation policy.");
    if ((task.sources !== undefined) !== (policy.sources === "domain-revisions"))
      throw new Error("A task's source references must match its declared source fencing policy.");
    if (
      new Set(task.sources?.map((source) => source.domainId) ?? []).size !==
      (task.sources?.length ?? 0)
    )
      throw new Error("A task supplied a source domain twice.");
    return {
      id: stableId(
        registration.pluginId,
        snapshot.domainId,
        snapshot.scope.threadId,
        "task",
        task.key,
      ),
      commandId: CommandId.make(input.commandId),
      threadId: snapshot.scope.threadId,
      request: {
        type: "plugin.task",
        pluginId: registration.pluginId,
        releaseId: registration.releaseId,
        domainId: snapshot.domainId,
        stateVersion: implementation.declaration.stateVersion,
        scope: snapshot.scope,
        ...(input.sessionId !== undefined &&
        input.commandScopeFence !== undefined &&
        input.taskClaim === undefined
          ? { workerCheckout: workerCheckout(input.commandScopeFence) }
          : {}),
        task,
        policy,
      },
    };
  });
  const occurredAt = DateTime.makeUnsafe(input.logicalTime);
  const events: OrchestrationV2DomainEvent[] = [];
  for (const [index, intent] of plan.intents.entries()) {
    if (intent.type !== "notice.publish") continue;
    events.push({
      type: "turn-item.updated",
      id: EventId.make(
        stableId(
          input.commandId,
          registration.pluginId,
          snapshot.domainId,
          "core-event",
          String(index),
        ),
      ),
      threadId: snapshot.scope.threadId,
      providerInstanceId: input.thread.providerInstanceId,
      occurredAt,
      payload: {
        type: "system_notice",
        id: TurnItemId.make(
          stableId(
            input.commandId,
            registration.pluginId,
            snapshot.domainId,
            "notice",
            String(index),
          ),
        ),
        threadId: snapshot.scope.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: registration.pluginId,
        startedAt: occurredAt,
        completedAt: occurredAt,
        updatedAt: occurredAt,
        message: intent.text,
        level: "info",
      },
    });
  }
  return {
    write: {
      pluginId: registration.pluginId,
      domainId: snapshot.domainId,
      scope: snapshot.scope,
      commandId: input.commandId,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      commandName: input.commandName,
      commandVersion: input.commandVersion,
      fingerprint: input.fingerprint,
      stateVersion: implementation.declaration.stateVersion,
      expectedRevision: snapshot.revision,
      ...(resets.length === 0 ? {} : { resets }),
      coreRevisions: input.coreRevisions,
      ...(input.taskClaim &&
      input.allowThreadAdvance &&
      // A wake changes nothing in the task's own thread.
      plan.intents.every(({ type }) => type === "thread.wake") &&
      !plan.jobs.length
        ? { allowThreadAdvance: true }
        : {}),
      ...(input.projectStorageRevisions === undefined
        ? {}
        : { projectStorageRevisions: input.projectStorageRevisions }),
      ...(input.commandScopeFence === undefined
        ? {}
        : { commandScopeFence: input.commandScopeFence }),
      ...(input.taskClaim?.sources === undefined ? {} : { sources: input.taskClaim.sources }),
      logicalTime: input.logicalTime,
      eventIds: plan.events.map((_, index) =>
        stableId(input.commandId, registration.pluginId, snapshot.domainId, "event", String(index)),
      ),
      plan,
    },
    events,
    effects: [
      ...effects,
      ...compileWakes({
        ...input,
        intents: plan.intents,
        projectId: snapshot.scope.projectId,
      }),
    ],
    isCurrent: () => registration.isCurrent() && targets.every((target) => target.isCurrent()),
    ...(input.taskClaim === undefined ? {} : { taskClaim: input.taskClaim }),
    ...(projectWrites === undefined ? {} : { projectWrites }),
  };
}

export interface ThreadlessPlanInput extends Pick<
  DomainPlanInput,
  | "lookupDomain"
  | "registration"
  | "commandId"
  | "commandName"
  | "commandVersion"
  | "fingerprint"
  | "logicalTime"
> {
  readonly scope: ThreadlessScope;
  readonly sessionId: string;
  readonly requestedByPerson?: boolean | undefined;
  readonly projectStorageRevisions: ReadonlyArray<DomainStore.ProjectStorageRevision>;
  /** Absent for the environment, which cannot be moved, archived or deleted. */
  readonly commandScopeFence?: DomainStore.CommandScopeFence;
  readonly plan: FeatureProjectPlan;
}

/** A command without a thread commits its writes, erasures and receipt. It has no state or jobs. */
export function compileThreadless(input: ThreadlessPlanInput): CompiledDomainPlan<ThreadlessScope> {
  const { registration, scope, sessionId, commandId } = input;
  const { result, projectWrites: writes = [], intents = [] } = input.plan;
  if (writes.length > 0 && registration.projectStorage === undefined)
    throw new Error("Project collection writes require declared project collections.");
  const domainId = registration.domain.declaration.localId;
  const { resets, targets } = compileErasures({ ...input, plan: { intents }, domainId }, writes);
  return {
    write: {
      pluginId: registration.pluginId,
      domainId,
      scope,
      commandId,
      sessionId,
      commandName: input.commandName,
      commandVersion: input.commandVersion,
      fingerprint: input.fingerprint,
      stateVersion: registration.domain.declaration.stateVersion,
      expectedRevision: 0,
      ...(resets.length > 0 && { resets }),
      coreRevisions: [],
      projectStorageRevisions: input.projectStorageRevisions,
      ...(input.commandScopeFence && { commandScopeFence: input.commandScopeFence }),
      logicalTime: input.logicalTime,
      eventIds: [],
      plan: { state: null, events: [], jobs: [], intents, result },
    },
    events: [],
    effects:
      scope.type === "project"
        ? compileWakes({ ...input, intents, projectId: scope.projectId })
        : [],
    isCurrent: () => registration.isCurrent() && targets.every((target) => target.isCurrent()),
    ...(writes.length > 0 && {
      projectWrites: registration.projectStorage!.compileWrites(writes, {
        scope,
        commandId,
        source: { type: "command", sessionId, domainId },
        isCurrent: registration.isCurrent,
      }),
    }),
  };
}
