import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type MessageId,
  EventId,
  CommandId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  NodeId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2Run,
  OrchestrationV2DomainEvent,
  type OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderThreadNativeMetadata,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { PluginInvocationScope, PluginReadScope } from "@t3tools/contracts/plugins";
import { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import {
  ThreadPolicyRefusal,
  ThreadPolicyOperationError,
  type ThreadPolicyApproval,
  type ThreadPolicyApprovalRespondRequest,
  type ThreadPolicyScope,
  type ThreadPolicyRebindRequest,
  sameThreadPolicy,
  threadPolicyOf,
} from "@t3tools/contracts/threadPolicy";
import type { FinalizationContributions } from "../plugins/FinalizationContributions.ts";
import type { ThreadPolicyPin } from "../plugins/ThreadPolicyRegistry.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ThreadRoutingCoordinator from "./ThreadRoutingCoordinator.ts";
import * as ProgressBuffer from "./ProgressBuffer.ts";
import { ReplayGap } from "./RecentEvents.ts";
import { isStepNodeItem } from "./threadHistoryPaging.ts";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2ExecutionNode,
} from "@t3tools/contracts/orchestrationV2";

import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as Statement from "effect/sql/Statement";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { replayAndBufferProjectedLiveEvents } from "./LiveStreamBudget.ts";
import type { UnsequencedProjectEvent } from "../persistence/OrchestrationEventStore.ts";
import { projectStoredEventForWire } from "./WireProjection.ts";
import { makeRunOutcomeRecorder, type RunOutcome } from "./RunMetrics.ts";

import { purgePluginDataEffect } from "../plugins/ProjectPluginData.ts";
import * as RemovalGuards from "./RemovalGuards.ts";

import { DispatchModeLimit, exceededDispatchModeLimit } from "./DispatchModeLimit.ts";
import * as DomainPlanner from "../plugins/DomainPlanner.ts";
import * as DomainStore from "../plugins/DomainStore.ts";

import * as AgentRequest from "../persistence/AgentRequest.ts";
import { remoteFollowUpSources } from "./capturedStopCleanup.ts";
import { isActiveRun } from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { personalRunIds, policyChildRuns } from "./PolicyChildRuns.ts";
import type { DelegatedStopScope, PolicyWorkStopTarget } from "./PolicyWorkStop.ts";
import { isBeforeProviderStart } from "./ProviderStartEvidence.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { makeStreamingTextLinker } from "./streamingText.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  closingSignal,
  decideSteer,
  isPendingSteer,
  legacySteerSignal,
  mayClaimSteer,
  PROCESS_LOSS_SIGNAL,
  type SteerSignal,
} from "./steerDeliveryDecisions.ts";
import { failedRunSteerSignal } from "./steerFollowUpRules.ts";
import { steerUpdates } from "./unconfirmedSteer.ts";
import type * as ThreadPolicyContinuationStore from "../plugins/ThreadPolicyContinuationStore.ts";
import * as ThreadPolicyApprovalStore from "../plugins/ThreadPolicyApprovalStore.ts";
import * as PolicyApproval from "./PolicyApproval.ts";
import { retryReopensRun } from "./stopDecisions.ts";
import type {
  CapturedContinuationApproval,
  ContinuationReadSet,
} from "../plugins/ThreadPolicyContinuation.ts";

export class EventSinkWriteError extends Schema.TaggedError<EventSinkWriteError>()(
  "EventSinkWriteError",
  {
    eventCount: Schema.Number,
    commandId: Schema.optional(CommandId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to write ${this.eventCount} orchestration V2 event(s).`;
  }
}

export class EventSinkStreamError extends Schema.TaggedError<EventSinkStreamError>()(
  "EventSinkStreamError",
  {
    threadId: Schema.optional(ThreadId),
    afterSequence: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.threadId === undefined
      ? "Failed to stream orchestration V2 events."
      : `Failed to stream orchestration V2 events for thread ${this.threadId}.`;
  }
}

export const EventSinkV2Error = Schema.Union([EventSinkWriteError, EventSinkStreamError]);
export type EventSinkV2Error = typeof EventSinkV2Error.Type;

const bindingsEqual = (left: unknown, right: unknown) =>
  DomainPlanner.canonicalJson(left) === DomainPlanner.canonicalJson(right);

const isDomainError = Schema.is(DomainStore.DomainError);

export class FeatureCommitHooks extends Context.Service<
  FeatureCommitHooks,
  {
    readonly prepareFinalization?: (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) => Effect.Effect<Effect.Effect<void, unknown> | undefined, unknown>;
    readonly admitFinalization?: FinalizationContributions["Service"]["admit"];
    readonly recordHostEvents?: (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) => Effect.Effect<void, unknown>;
    readonly eraseProjectSource?: (
      scope: PluginReadScope,
      pluginId: string,
      sourceId: string,
    ) => Effect.Effect<void, unknown>;
    readonly previewEvents?: (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      commandType?: string,
    ) => Effect.Effect<void>;
    /** Ends a thread's feature preview sessions after a committed Stop, interrupt or delete. */
    readonly stopThread?: (threadId: ThreadId, deleted: boolean) => Effect.Effect<void>;
    /** Observes terminal runs in the same transaction as their events. */
    readonly continuations?: ThreadPolicyContinuationStore.ThreadPolicyContinuationStore["Service"];
    readonly approvals?: ThreadPolicyApprovalStore.ThreadPolicyApprovalStore["Service"];
  }
>()("t3/orchestration-v2/EventSink/FeatureCommitHooks") {}

interface ProviderBatchPublication {
  readonly publish: Array<Effect.Effect<void>>;
  readonly checks: Array<Effect.Effect<void, unknown>>;
  eventCount: number;
}
const CurrentProviderBatch = Context.Reference<ProviderBatchPublication | undefined>(
  "t3/orchestration-v2/EventSink/CurrentProviderBatch",
  { defaultValue: () => undefined },
);
/** The server owns `nativeHistory`; a write that does not change it leaves the field out. */
export const withoutNativeHistory = ({
  nativeHistory: _nativeHistory,
  ...thread
}: OrchestrationV2ProviderThread): Omit<OrchestrationV2ProviderThread, "nativeHistory"> => thread;

// Projecting `provider-thread.updated` also rewrites its app thread's row.
const projectedThreadIds = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  events.flatMap((event) =>
    event.type === "provider-thread.updated" && event.payload.appThreadId !== null
      ? [event.threadId, event.payload.appThreadId]
      : [event.threadId],
  );

/** A delegated child that its parent's Stop settles in the same commit. */
export interface SettledChild {
  readonly threadId: ThreadId;
  /** False when the child had nothing to stop, so its other thread work stays. */
  readonly stopped: boolean;
  /** A finished run closed by its cohort alone; a checkpoint may be updating the rest of it. */
  readonly closedRunId?: RunId;
  readonly cancelUnsettledEffects?: EffectCancellation;
}

export type EffectCancellation = Omit<
  Extract<
    Parameters<EffectOutbox.EffectOutboxV2Shape["cancelUnsettled"]>[0],
    { readonly effectTypes: ReadonlyArray<string> }
  >,
  "threadId"
>;

type RunField = "delegatedCompletion" | "delegatedTaskId";
/** Commands change these fields of runs whose provider can write the rest at the same time. */
export type RunFieldUpdates = ReadonlyMap<RunId, RunField>;

export type SteerTransition =
  | { readonly signal: "offer"; readonly attemptId: RunAttemptId | null }
  | { readonly signal: Exclude<SteerSignal, "offer"> };

export interface EventSinkV2Shape {
  /** Only a committed offer permits the adapter call. */
  readonly updateSteer: (
    input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly providerTurnId: OrchestrationV2TurnItem["providerTurnId"];
    } & SteerTransition,
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  /**
   * Cancels a thread's unsettled steers after their server process ended. One that was never
   * attempted runs next; one that may have arrived is reported instead.
   */
  readonly settleSteersAfterProcessLoss: (input: {
    readonly threadId: ThreadId;
    readonly reason: string;
  }) => Effect.Effect<number, EventSinkV2Error>;
  readonly commitFeatureCommand: (
    input: DomainPlanner.CompiledDomainPlan<PluginInvocationScope>,
  ) => Effect.Effect<
    { readonly receipt: DomainStore.DomainReceipt; readonly replayed: boolean },
    DomainStore.DomainError
  >;
  readonly drainProviderEvents: Effect.Effect<void, EventSinkWriteError>;
  readonly afterProviderCommit: (effect: Effect.Effect<void>) => Effect.Effect<void>;
  readonly flushProviderEvents: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<void, EventSinkWriteError>;
  readonly consumeProviderEvents: <A extends { readonly type: string }, E, R, E2, R2>(
    source: Stream.Stream<A, E, R>,
    process: (event: A) => Effect.Effect<void, E2, R2>,
    after: Effect.Effect<boolean, E2, R2>,
    runId?: RunId,
  ) => Effect.Effect<void, E | E2 | EventSinkWriteError, R | R2>;

  /** Normalize and persist an ordered group against one transaction; publish after its commit. */
  readonly withProviderBatch: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | EventSinkV2Error, R>;

  readonly write: (input: {
    readonly importedOrdinals?: boolean;
    readonly skipUnchangedNode?: boolean;
    /** Copies threads this database already held, which may sit in a deleted project. */
    readonly importedHistory?: boolean;
    /** Every event was just decoded with the domain schema, so the store may skip encoding it again. */
    readonly decoded?: boolean;
    /** Return no events if another thread owns this native session at commit time. */
    readonly unlessNativeThreadOwned?: Pick<
      OrchestrationV2ProviderThread,
      "driver" | "providerInstanceId" | "appThreadId" | "nativeThreadRef"
    >;
    /** Return no events unless this holds at commit time. */
    readonly onlyIf?: Effect.Effect<boolean>;
    readonly guardPendingRequestCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly moveTurnItemToEnd?: OrchestrationV2TurnItem["id"];
    /** Superseded provider-session.updated sequences deleted in the same transaction after insert. */
    readonly replaceProviderSessionSequences?: ReadonlyArray<number>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeWithEffects: (input: {
    readonly threadPolicyPins?: ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly pin: ThreadPolicyPin;
    }>;
    /**
     * Rebuilds each run.updated from the stored row with only its delegatedCompletion replaced.
     * The batch must not also change that run's lifecycle.
     */
    readonly updateDelegatedCompletionOnly?: boolean;
    /** Each provider-thread.updated keeps the stored row's contextUsage. */
    readonly keepStoredContextUsage?: boolean;
    readonly unlessNativeThreadOwned?: Pick<
      OrchestrationV2ProviderThread,
      "driver" | "providerInstanceId" | "appThreadId" | "nativeThreadRef"
    >;
    readonly onlyIf?: Effect.Effect<boolean>;
    readonly guardPendingRequestCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeIfRunCurrent: (input: {
    readonly guardPendingRequestCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId | null;
    readonly expectedStatus: OrchestrationV2Run["status"];
    /** Host-only checks for abandoning or delivering to a native session. */
    readonly contextTransition?: {
      readonly isCurrent: Effect.Effect<boolean>;
      readonly isGenerationCurrent: () => boolean;
    };
    /** A dropped replacement prompt proves these carried inputs were never read. */
    readonly droppedSteerMessageIds?: ReadonlyArray<MessageId>;
    /** Cancel only this run's start after proving that its attempt never reached provider I/O. */
    readonly cancelUnstartedRun?: true;
    /** Also refuse while this run interrupt request is stored without its result. */
    readonly unlessInterruptRequested?: {
      readonly requestId: OrchestrationV2TurnItem["id"];
      readonly resultId: OrchestrationV2TurnItem["id"];
    };
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
    readonly cancelUnsettledEffects?: EffectCancellation;
    /**
     * The roster this write's provider thread started from. What changed since is applied to the
     * stored roster, which can be newer. A write in "starting" without it keeps the stored roster.
     */
    readonly loadedFromBackgroundTasks?: OrchestrationV2ProviderThread["pendingBackgroundTasks"];
    /** Like writeWithEffects' keepStoredContextUsage. */
    readonly keepStoredContextUsage?: boolean;
    /** Leaves out each provider-turn.updated whose stored turn has already ended. */
    readonly keepEndedProviderTurns?: boolean;
    /** Let pending completions settle, then refuse unless each turn is still cancelled or interrupted. */
    readonly whileProviderTurnsStopped?: ReadonlyArray<ProviderTurnId>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /**
   * Commits only if the expected attempt and ordinal still own the provider thread, protecting newer attempts.
   * Until a newer run that claimed the thread has a provider turn, only the older run hears about
   * background work, so its roster still commits, onto the newer run's row.
   */
  readonly writeIfProviderThreadOwner: (input: {
    readonly guardPendingRequestCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly providerThreadId: ProviderThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId;
    readonly expectedLastRunOrdinal: number;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Compare the full row with missing defaults filled in. Some writers do not advance updatedAt. */
  readonly writeIfProviderThreadUnchanged: (input: {
    readonly expected: OrchestrationV2ProviderThread;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored turn item still equals expected. */
  readonly writeIfTurnItemUnchanged: (input: {
    readonly expected: OrchestrationV2TurnItem;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored subagent still equals expected. */
  readonly writeIfSubagentUnchanged: (input: {
    readonly expected: OrchestrationV2Subagent;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  readonly commitCommand: (input: {
    readonly policyRequest?: ThreadPolicyRebindRequest;
    readonly approvalProposal?: {
      readonly record: ThreadPolicyApprovalStore.StoredApproval;
      readonly plan: DomainPlanner.CompiledDomainPlan;
      readonly continuationClaim?: ThreadPolicyContinuationStore.ContinuationClaim;
    };
    readonly approvalResolution?: {
      readonly request: ThreadPolicyApprovalRespondRequest;
      readonly principal: string;
      readonly sourceCommandId: CommandId;
      readonly status: Exclude<ThreadPolicyApproval["status"], "pending">;
      readonly continuation?: {
        readonly outcome: "complete" | "continue";
        readonly followupRunId?: RunId;
      };
    };
    readonly approvalExpiryScope?: ThreadPolicyScope;
    readonly domainPlan?: DomainPlanner.CompiledDomainPlan;
    /** The host consumes the observation in the same transaction as its decision. */
    readonly continuation?: {
      readonly claim: ThreadPolicyContinuationStore.ContinuationClaim;
      readonly outcome: "complete" | "continue" | "refused";
      readonly followupRunId?: RunId;
      readonly isCurrent: () => boolean;
      readonly readSet?: ContinuationReadSet;
    };
    /** Host-owned registration fences; no plugin callback executes in the transaction. */
    readonly threadPolicyPins?: ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly pin: ThreadPolicyPin;
    }>;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
    readonly cancelUnsettledEffects?: EffectCancellation;
    /** Like writeWithEffects' updateDelegatedCompletionOnly, for this run's run.updated only. */
    readonly updateDelegatedCompletionOnlyRunId?: RunId;
    /** Delegated children whose own Stop is in `events`; the caller holds their locks. */
    readonly settledChildren?: ReadonlyArray<SettledChild>;
    /** The same for each run listed here, replacing the field it names. */
    readonly runFieldUpdates?: RunFieldUpdates;
    /** Reject the command if a thread other than threadId is in this group at commit time. */
    readonly unlessGroupShared?: string;
  }) => Effect.Effect<
    {
      readonly receipt: CommandReceiptStore.CommandReceiptV2;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
      readonly committed: boolean;
      readonly cancelledEffectIds: ReadonlyArray<string>;
    },
    EventSinkV2Error
  >;
  readonly commitRejectedCommand: (input: {
    readonly policyRequest?: ThreadPolicyRebindRequest;
    readonly policyRefusal?: ThreadPolicyRefusal;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.CommandReceiptV2, EventSinkV2Error>;
  readonly commitProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly event: UnsequencedProjectEvent;
    /** Runs before a new command commits, outside the transaction; a failure commits nothing. */
    readonly beforeCommit?: Effect.Effect<void, unknown>;
  }) => Effect.Effect<
    { readonly receipt: CommandReceiptStore.ProjectCommandReceiptV2; readonly committed: boolean },
    EventSinkV2Error
  >;
  readonly commitRejectedProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.ProjectCommandReceiptV2, EventSinkV2Error>;
  readonly stream: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    /** Attach before reading current state. Internal readers only. */
    readonly liveOnly?: Effect.Effect<void>;
    /** Ends at this sequence instead of following live events. */
    readonly throughSequence?: number;
    /** Bound RPC subscribers; internal workers must not drop their subscription under load. */
    readonly bounded?: boolean;
    /** Skips streaming progress that background reactors never read. */
    readonly reactor?: ReactorEventStream;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
  readonly latestSequence: (input?: {
    readonly threadId?: ThreadId;
  }) => Effect.Effect<number, EventSinkV2Error>;
  readonly readByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
}

/**
 * `withTurnItems` drops message and node streaming updates; `lifecycle` also drops
 * turn-item updates. Both keep every other event in commit order.
 */
export type ReactorEventStream = "withTurnItems" | "lifecycle";

const reactorEventStreamIncludes = (
  reactor: ReactorEventStream,
  stored: OrchestrationV2StoredEvent,
) =>
  stored.event.type !== "message.updated" &&
  stored.event.type !== "node.updated" &&
  (reactor === "withTurnItems" || stored.event.type !== "turn-item.updated");

// Reuses the batch when nothing is skipped, the common case outside streaming.
const reactorBatch = (
  reactor: ReactorEventStream,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) =>
  events.every((stored) => reactorEventStreamIncludes(reactor, stored))
    ? events
    : events.filter((stored) => reactorEventStreamIncludes(reactor, stored));

export class EventSinkV2 extends Context.Service<EventSinkV2, EventSinkV2Shape>()(
  "t3/orchestration-v2/EventSink/EventSinkV2",
) {}

// Decode only the defaults. Decoding a stored row can discard unknown fields
// or turn a newer task kind into "background_task".
const providerThreadDefaults = Schema.decodeSync(
  OrchestrationV2ProviderThread.mapFields(
    Struct.pick(["pendingBackgroundTasks", "contextUsage", "nativeMetadata", "goal"]),
  ),
)({});

const providerThreadWithDefaults = (json: string) => ({
  ...providerThreadDefaults,
  ...(JSON.parse(json) as Record<string, unknown>),
});

const matchesProviderThreadWithDefaults = (stored: string, expected: string) => {
  try {
    return NodeUtil.isDeepStrictEqual(
      providerThreadWithDefaults(stored),
      providerThreadWithDefaults(expected),
    );
  } catch {
    return false;
  }
};

const layerBase: Layer.Layer<
  EventSinkV2,
  never,
  | CommandReceiptStore.CommandReceiptStoreV2
  | EffectOutbox.EffectOutboxV2
  | EventStore.EventStoreV2
  | ProjectionStore.ProjectionStoreV2
  | ProjectStore.ProjectStoreV2
  | SqlClient.SqlClient
  | TurnItemPositionStore.TurnItemPositionStoreV2
> = Layer.effect(
  EventSinkV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const clock = yield* Clock.Clock;
    const featureDomains = Option.getOrUndefined(
      yield* Effect.serviceOption(DomainStore.DomainStore),
    );
    const featureHooks = Option.getOrUndefined(yield* Effect.serviceOption(FeatureCommitHooks));
    const continuations = featureHooks?.continuations;
    const approvals = featureHooks?.approvals;
    const commandReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const liveEvents = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
    const liveReactorEvents: Record<
      ReactorEventStream,
      PubSub.PubSub<OrchestrationV2StoredEvent>
    > = {
      withTurnItems: yield* PubSub.unbounded<OrchestrationV2StoredEvent>(),
      lifecycle: yield* PubSub.unbounded<OrchestrationV2StoredEvent>(),
    };
    // Channels per thread, counted rather than set: a released channel can close after its replacement opens.
    const threadChannelCounts = new Map<ThreadId, number>();
    const liveEventsByThread = yield* RcMap.make({
      lookup: (threadId: ThreadId) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            threadChannelCounts.set(threadId, (threadChannelCounts.get(threadId) ?? 0) + 1);
          }).pipe(Effect.andThen(PubSub.unbounded<OrchestrationV2StoredEvent>())),
          (pubsub) =>
            Effect.sync(() => {
              const count = (threadChannelCounts.get(threadId) ?? 1) - 1;
              if (count > 0) threadChannelCounts.set(threadId, count);
              else threadChannelCounts.delete(threadId);
            }).pipe(Effect.andThen(PubSub.shutdown(pubsub))),
        ),
    });
    const liveEventsByType = new Map<
      OrchestrationV2DomainEvent["type"],
      PubSub.PubSub<OrchestrationV2StoredEvent>
    >();
    const publishLiveEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2StoredEvent>) {
        if (events.length === 0) return;
        yield* PubSub.publishAll(liveEvents, events);
        const withTurnItems = reactorBatch("withTurnItems", events);
        if (withTurnItems.length > 0) {
          yield* PubSub.publishAll(liveReactorEvents.withTurnItems, withTurnItems);
          const lifecycle = reactorBatch("lifecycle", withTurnItems);
          if (lifecycle.length > 0)
            yield* PubSub.publishAll(liveReactorEvents.lifecycle, lifecycle);
        }
        for (const [type, pubsub] of liveEventsByType) {
          const matched = events.filter((stored) => stored.event.type === type);
          if (matched.length > 0) yield* PubSub.publishAll(pubsub, matched);
        }
        if (!events.some((stored) => threadChannelCounts.has(stored.event.threadId))) return;
        // Only subscribers create a channel. Borrow it for this publication if it exists.
        yield* Effect.scoped(
          Effect.gen(function* () {
            for (const [threadId, batch] of Map.groupBy(
              events,
              (stored) => stored.event.threadId,
            )) {
              if (!threadChannelCounts.has(threadId)) continue;
              const channel = yield* RcMap.getOption(liveEventsByThread, threadId);
              if (Option.isSome(channel)) yield* PubSub.publishAll(channel.value, batch);
            }
          }),
        );
      });
    // A thread's lineage never changes after creation. Knowing it lets a finished run commit without
    // a read; see prepareKnownOutcomes.
    const subagentThreads = new Map<ThreadId, boolean>();
    const rememberLineage = ({ id, lineage }: Pick<OrchestrationV2AppThread, "id" | "lineage">) => {
      const isSubagent = lineage.relationshipToParent === "subagent";
      subagentThreads.set(id, isSubagent);
      if (subagentThreads.size > 4096) {
        subagentThreads.delete(subagentThreads.keys().next().value!);
      }
      return isSubagent;
    };
    const runOutcomes = makeRunOutcomeRecorder((threadId) => {
      const known = subagentThreads.get(threadId);
      return known === undefined
        ? // One payload row; unlike the shell, it still resolves a deleted child thread.
          projectionStore.getThread(threadId).pipe(Effect.map(rememberLineage))
        : Effect.succeed(known);
    });
    // Outcomes without a read, so they can be prepared before the write starts. Undefined when a
    // finished run's lineage is unknown and has to be read inside the transaction.
    const prepareKnownOutcomes = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) {
      let unknown = false;
      const outcomes = yield* makeRunOutcomeRecorder((threadId) =>
        Effect.sync(() => {
          const created = events.find(
            (event) => event.type === "thread.created" && event.payload.id === threadId,
          );
          const known =
            created?.type === "thread.created"
              ? created.payload.lineage.relationshipToParent === "subagent"
              : subagentThreads.get(threadId);
          unknown ||= known === undefined;
          return known ?? false;
        }),
      ).prepare(events.map((event) => ({ event })));
      return unknown ? undefined : outcomes;
    });
    // RPC and guest streams must reload on rejection. Internal subscribers stay
    // attached so they also see the failure or Stop that follows.
    const reload = yield* RcMap.make({
      lookup: (_id: ThreadId) => Deferred.make<never, ReplayGap>(),
    });
    const recent = eventStore.recent;
    const progressRejected = Schema.is(ProgressBuffer.ProgressRejected);
    const isProjectionError = Schema.is(ProjectionStore.ProjectionStoreV2Error);
    recent.live = true;
    const running = new Map<
      RunId,
      { run: OrchestrationV2Run; nodes: Map<NodeId, OrchestrationV2ExecutionNode> }
    >();
    const turns = new Map<ProviderTurnId, OrchestrationV2ProviderTurn>();
    const linkStreamingText = makeStreamingTextLinker();
    // Recorded before publication, so an interrupted publish cannot lose a committed outcome.
    const publishStoredEvents = (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      outcomes: { readonly runs: ReadonlyArray<RunOutcome> },
      buffered = false,
    ) =>
      (events.some(
        ({ event }) => event.type === "run.updated" && event.payload.completedAt !== null,
      )
        ? (featureHooks?.previewEvents?.(events) ?? Effect.void)
        : Effect.void
      ).pipe(
        Effect.andThen(runOutcomes.record(outcomes.runs)),
        Effect.andThen(
          Effect.sync(() => {
            for (const { event } of events) {
              if (event.type === "thread.created") rememberLineage(event.payload);
              if (event.type === "run.created" || event.type === "run.updated") {
                const run = event.payload;
                if (run.status === "running") {
                  running.set(run.id, { run, nodes: running.get(run.id)?.nodes ?? new Map() });
                } else running.delete(run.id);
              } else if (event.type === "provider-turn.updated") {
                if (event.payload.status === "running" && event.payload.runAttemptId !== null)
                  turns.set(event.payload.id, event.payload);
                else turns.delete(event.payload.id);
              } else if (event.type === "turn-item.updated" && !buffered) {
                turnItemPositions.persisted(event.payload);
              } else if (event.type === "node.updated" && event.payload.runId !== null) {
                running.get(event.payload.runId)?.nodes.set(event.payload.id, event.payload);
              }
              // Links hold on to text, so a thread nobody is subscribed to gets none.
              if (threadChannelCounts.has(event.threadId)) linkStreamingText(event);
            }
          }),
        ),
        Effect.andThen(eventStore.publishCommitted(events)),
        Effect.andThen(publishLiveEvents(events)),
      );
    const publishWrite = Effect.fnUntraced(function* (
      effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>,
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      outcomes: { readonly runs: ReadonlyArray<RunOutcome> } = { runs: [] },
    ) {
      if (effects.length > 0) {
        yield* effectOutbox.notifyAvailable(EffectOutbox.lanesForEffects(effects), effects.length);
      }
      yield* publishStoredEvents(events, outcomes);
    });

    // Serialize commit and publish; reordered publication makes clients drop earlier sequences.
    const publishLane = yield* Semaphore.make(1);
    // Private to the current writer. A rollback leaves recent.head unchanged.
    let allocated = recent.allocationHead;
    const append = (input: Parameters<typeof eventStore.append>[0]) =>
      eventStore.append({ ...input, firstSequence: allocated + 1 }).pipe(
        Effect.tap((events) =>
          Effect.sync(() => {
            allocated += events.length;
          }),
        ),
      );
    const publishInOrder = <A, E, R>(
      commit: (
        takeLane: Effect.Effect<void>,
        restore: typeof Effect.interruptible,
      ) => Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      Effect.uninterruptibleMask((restore) => {
        let holdsLane = false;
        const takeLane = publishLane.take(1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              holdsLane = true;
              allocated = recent.allocationHead;
            }),
          ),
          Effect.uninterruptible,
        );
        // Cancellation may roll back the transaction's work. Once it commits,
        // every subscriber must hear about it before this writer can exit.
        // Otherwise a failed child run can leave its parent's task running.
        return commit(takeLane, restore).pipe(
          Effect.tap(publish),
          Effect.ensuring(Effect.suspend(() => (holdsLane ? publishLane.release(1) : Effect.void))),
        );
      });

    const progress = yield* ProgressBuffer.make(
      {
        ...projectionStore,
        saveProgress: (events, durableFloor) =>
          Effect.suspend(() => {
            // One for each record, and the last for owners that the save invalidates without a name.
            const floor = Math.max(recent.allocationHead, durableFloor ?? 0) + events.length;
            const revision = recent.reserveSequence(floor);
            return projectionStore.saveProgress(events, revision).pipe(
              Effect.andThen(eventStore.recordProgressChanges(revision, events)),
              Effect.tap((ids) => featureDomains?.bumpCoreRevisions(ids) ?? Effect.void),
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new ProjectionStore.ProjectionStoreApplyEventError({
                    eventType: "progress",
                    cause,
                  }),
              ),
            );
          }),
      },
      turnItemPositions,
      (threadId) => {
        recent.invalidate(threadId);
        return Effect.scoped(
          Effect.gen(function* () {
            const signal = yield* RcMap.getOption(reload, threadId);
            if (Option.isSome(signal)) {
              yield* RcMap.invalidate(reload, threadId);
              yield* Deferred.fail(signal.value, new ReplayGap());
            }
          }),
        );
      },
      () => recent.head,
      eventStore.markProgressRejected.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectionStore.ProjectionStoreApplyEventError({ eventType: "progress", cause }),
        ),
      ),
      // Progress can still arrive while the SQL runs. Hold the lane from COMMIT
      // through afterCommit, so finalization always sees any rejected rows.
      (save) =>
        publishInOrder(
          (takeLane, restore) => sql.withTransaction(restore(save).pipe(Effect.andThen(takeLane))),
          () => Effect.void,
        ),
    );

    // Waiting for the writer stays interruptible. Once the batch is sent it can commit, so from there
    // publication completes even if the caller was interrupted meanwhile.
    const commitAtomicAndPublish = <A, E, R>(
      commit: (batch: SqlClient.SqlClient["batch"]) => Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      Effect.uninterruptibleMask((restore) => {
        let holdsLane = false;
        let committedResult: { readonly value: A } | undefined;
        const takeLane = publishLane.take(1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              holdsLane = true;
              allocated = recent.allocationHead;
            }),
          ),
          Effect.uninterruptible,
        );
        return restore(
          NodeSqliteClient.withAtomicBatches(sql, (batch) =>
            Effect.uninterruptible(
              takeLane.pipe(
                Effect.andThen(commit(batch)),
                Effect.tap((value) =>
                  sql.afterCommit(
                    Effect.sync(() => {
                      committedResult = { value };
                    }),
                  ),
                ),
              ),
            ),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              (committedResult !== undefined ? publish(committedResult.value) : Effect.void).pipe(
                Effect.ensuring(
                  Effect.suspend(() => (holdsLane ? publishLane.release(1) : Effect.void)),
                ),
              ),
            ),
          ),
        );
      });

    const commitThenPublishNow = <A, E, R, CheckError = never>(
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
      ids?: ReadonlyArray<ThreadId>,
      completing?: RunId,
      check?: (committed: A) => Effect.Effect<void, CheckError>,
      beforeLane?: Effect.Effect<A | undefined, E, R>,
    ) =>
      Effect.suspend(() => {
        const undo: Array<() => void> = [];
        return publishInOrder(
          (takeLane, restore) =>
            sql
              .withTransaction(
                Effect.gen(function* () {
                  // Source checks may await a plugin operation; do not hold publication while waiting.
                  const early = beforeLane === undefined ? undefined : yield* restore(beforeLane);
                  if (early !== undefined) return early;
                  yield* takeLane;
                  yield* progress.save(ids, completing);
                  allocated = recent.allocationHead;
                  const result = yield* restore(transaction).pipe(
                    Effect.provideService(TurnItemPositionStore.Undo, undo),
                  );
                  yield* check?.(result) ?? Effect.void;
                  return result;
                }).pipe(Effect.provideService(ProgressBuffer.writing, true)),
              )
              .pipe(
                Effect.onError(() =>
                  Effect.sync(() => {
                    for (const revert of undo.reverse()) revert();
                  }),
                ),
              ),
          (result) => sql.afterCommit(publish(result)),
        );
      });

    // A user can answer after terminal normalization reads the pending request.
    // Recheck inside the write transaction so stale cleanup cannot erase answers.
    const guardRequestCancellations =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
        const staleRequests = new Set<RuntimeRequestId>();
        const staleNodes = new Set<NodeId>();
        // A live adapter can send the node and card separately, after the request
        // cancellation lost a race to an answer. Turn-end batches are checked below.
        const single = events.length === 1 ? events[0] : undefined;
        if (single?.type === "node.updated" || single?.type === "turn-item.updated") {
          const requestId =
            single.type === "node.updated" && single.payload.kind === "user_input_request"
              ? single.payload.runtimeRequestId
              : single.type === "turn-item.updated" && single.payload.type === "user_input_request"
                ? single.payload.requestId
                : null;
          if (requestId !== null && single.payload.status === "cancelled") {
            const request = yield* projectionStore.getRuntimeRequest(single.threadId, requestId);
            if (request?.status === "resolved") return [];
          }
          return events;
        }
        for (const event of events) {
          if (event.type !== "runtime-request.updated" || event.payload.status !== "cancelled")
            continue;
          const current = yield* projectionStore.getRuntimeRequest(
            event.threadId,
            event.payload.id,
          );
          if (
            current?.status !== "pending" ||
            current.kind !== event.payload.kind ||
            current.providerTurnId !== event.payload.providerTurnId ||
            current.responseCapability.type === "message"
          ) {
            staleRequests.add(event.payload.id);
            staleNodes.add(event.payload.nodeId);
          }
        }
        return events.filter((event) => {
          switch (event.type) {
            case "runtime-request.updated":
              return event.payload.status !== "cancelled" || !staleRequests.has(event.payload.id);
            case "node.updated":
              return event.payload.status !== "cancelled" || !staleNodes.has(event.payload.id);
            case "turn-item.updated":
              return (
                (event.payload.type !== "user_input_request" &&
                  event.payload.type !== "approval_request") ||
                event.payload.status !== "cancelled" ||
                !staleRequests.has(event.payload.requestId)
              );
            default:
              return true;
          }
        });
      });

    // Live adapters report a resolved question from their own pending copy, which
    // carries neither the answer nor the thread that supplied it.
    const decodeStoredAnswers = Schema.decodeUnknownEffect(
      Schema.fromJsonString(ProviderUserInputAnswers),
    );
    // The enclosing write span already traces this projection bookkeeping.
    const keepRecordedAnswer = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (
        event.type === "runtime-request.updated" &&
        event.payload.kind === "user_input" &&
        event.payload.answers === undefined
      ) {
        const rows = yield* sql<{ readonly answers: string | null }>`
          SELECT json_extract(payload_json, '$.answers') AS answers
          FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${event.threadId} AND runtime_request_id = ${event.payload.id}
        `;
        const stored = rows[0]?.answers;
        if (stored != null) {
          const answers = yield* decodeStoredAnswers(stored);
          return { ...event, payload: { ...event.payload, answers } };
        }
      }
      if (
        event.type === "turn-item.updated" &&
        event.payload.type === "user_input_request" &&
        event.payload.questionAnswer === undefined
      ) {
        const current = yield* projectionStore.getTurnItem({
          threadId: event.payload.threadId,
          itemId: event.payload.id,
        });
        if (
          current?.type === "user_input_request" &&
          current.questionAnswer?.requestId === event.payload.requestId
        ) {
          return {
            ...event,
            payload: {
              ...event.payload,
              questionAnswer: current.questionAnswer,
              ...(current.answeredBy === undefined ? {} : { answeredBy: current.answeredBy }),
            },
          };
        }
      }
      return event;
    });

    // Some agents report usage after their turn settles. The adapter publishes that report
    // session-scoped, so it is stored while the run's own older snapshots of the thread are
    // still queued. A run's snapshot never replaces usage stored from a newer report.
    const decodeStoredContextUsage = Schema.decodeUnknownEffect(
      Schema.fromJsonString(ThreadTokenUsageSnapshot),
    );
    const decodeStoredDeliveredInstructions = Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        OrchestrationV2ProviderThreadNativeMetadata.fields.deliveredInstructions,
      ),
    );
    // The enclosing write span already traces this projection bookkeeping.
    const keepNewerContextUsage = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
      keepStored: boolean,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (event.type !== "provider-thread.updated" || (!keepStored && event.runId == null)) {
        return event;
      }
      const rows = yield* sql<{
        readonly context_usage: string | null;
        readonly delivered_instructions: string | null;
        readonly updated_at: string | null;
      }>`
        SELECT
          json_extract(payload_json, '$.contextUsage') AS context_usage,
          json_extract(payload_json, '$.nativeMetadata.deliveredInstructions')
            AS delivered_instructions,
          json_extract(payload_json, '$.updatedAt') AS updated_at
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${event.payload.id}
        LIMIT 1
      `;
      const stored = rows[0];
      if (stored === undefined) return event;
      const storedUpdatedAt =
        stored.updated_at === null ? null : DateTime.makeUnsafe(stored.updated_at);
      const olderSnapshot =
        storedUpdatedAt !== null &&
        DateTime.isGreaterThan(storedUpdatedAt, event.payload.updatedAt);
      if (!keepStored && !olderSnapshot) return event;
      const contextUsage =
        stored.context_usage === null
          ? null
          : yield* decodeStoredContextUsage(stored.context_usage);
      const { deliveredInstructions: snapshotInstructions, ...nativeMetadata } =
        event.payload.nativeMetadata ?? {};
      // A compaction reported after the turn settled drops this record; an older one must not return.
      const deliveredInstructions =
        stored.delivered_instructions === null
          ? undefined
          : yield* decodeStoredDeliveredInstructions(stored.delivered_instructions);
      return {
        ...event,
        payload: {
          ...event.payload,
          contextUsage,
          ...(snapshotInstructions === undefined && deliveredInstructions === undefined
            ? {}
            : {
                nativeMetadata: {
                  ...nativeMetadata,
                  ...(deliveredInstructions === undefined ? {} : { deliveredInstructions }),
                },
              }),
          // Keep the stored report's time, or the next older snapshot would look newer.
          ...(olderSnapshot && storedUpdatedAt !== null ? { updatedAt: storedUpdatedAt } : {}),
        },
      };
    });

    const readStoredProviderThread = Effect.fnUntraced(function* (id: ProviderThreadId) {
      const rows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${id}
        LIMIT 1
      `;
      return rows[0] === undefined
        ? undefined
        : yield* ProjectionStore.decodeProviderThreadPayload(rows[0].payload_json);
    });

    const decodeStoredGoal = Schema.decodeUnknownEffect(
      Schema.fromJsonString(OrchestrationV2ProviderGoal),
    );
    // Stop settles from a snapshot it read before the agent's goal change was stored. Only the
    // agent knows whether its goal survives Stop, so the stored goal wins.
    const keepStoredGoal = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (event.type !== "provider-thread.updated") return event;
      const rows = yield* sql<{ readonly goal: string | null }>`
        SELECT json_extract(payload_json, '$.goal') AS goal
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${event.payload.id}
        LIMIT 1
      `;
      const stored = rows[0];
      if (stored === undefined) return event;
      const goal = stored.goal === null ? null : yield* decodeStoredGoal(stored.goal);
      return { ...event, payload: { ...event.payload, goal } };
    });

    // Before a run's turn starts, an older run can still store the roster, so the snapshot that
    // the starting run read earlier must not put ended work back.
    const keepStoredBackgroundTasks = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
      loadedFrom: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (event.type !== "provider-thread.updated") return event;
      const loaded = event.payload.pendingBackgroundTasks ?? [];
      const stored = yield* readStoredProviderThread(event.payload.id);
      if (stored === undefined) return event;
      const storedTasks = stored.pendingBackgroundTasks ?? [];
      if (loaded.length === 0 && storedTasks.length === 0) return event;
      const idsOf = (tasks: typeof loaded) => new Set(tasks.map((task) => task.taskId));
      const before = idsOf(loadedFrom ?? loaded);
      const loadedIds = idsOf(loaded);
      const storedIds = idsOf(storedTasks);
      return {
        ...event,
        payload: {
          ...event.payload,
          pendingBackgroundTasks: [
            ...storedTasks.filter((task) => !before.has(task.taskId) || loadedIds.has(task.taskId)),
            ...loaded.filter((task) => !before.has(task.taskId) && !storedIds.has(task.taskId)),
          ],
        },
      };
    });

    const isStoredProviderTurnEnded = Effect.fnUntraced(function* (id: ProviderTurnId) {
      const rows = yield* sql<{ readonly status: string }>`
        SELECT status
        FROM orchestration_v2_projection_provider_turns
        WHERE provider_turn_id = ${id}
          AND status NOT IN ('pending', 'running')
        LIMIT 1
      `;
      return rows.length > 0;
    });

    const runOrdinalsIn = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      new Map(
        events.flatMap((event) =>
          event.type === "run.created" || event.type === "run.updated"
            ? [[event.payload.id, event.payload.ordinal] as const]
            : [],
        ),
      );

    const normalizeEvents = Effect.fnUntraced(function* (
      input: ReadonlyArray<OrchestrationV2DomainEvent>,
      moveTurnItemToEnd?: OrchestrationV2TurnItem["id"],
      keepStoredContextUsage = false,
    ) {
      const events = yield* ThreadRoutingCoordinator.addSettlements(
        input,
        sql,
        projectionStore,
        idAllocator,
      );
      const runOrdinals = runOrdinalsIn(events);
      return yield* Effect.forEach(
        events,
        (input) =>
          Effect.gen(function* (): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
            const event = yield* keepNewerContextUsage(
              yield* keepRecordedAnswer(input),
              keepStoredContextUsage,
            );
            if (event.type !== "turn-item.updated") return event;
            const payload = yield* turnItemPositions.normalize(
              event.payload,
              event.payload.runId === null ? undefined : runOrdinals.get(event.payload.runId),
              event.payload.id === moveTurnItemToEnd,
            );
            return { ...event, payload };
          }),
        { concurrency: 1 },
      );
    });

    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    const applyStoredEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (
        storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
        {
          importedHistory = false,
          read,
        }: {
          readonly importedHistory?: boolean | undefined;
          /** Threads this transaction has read and not changed since. */
          readonly read?: ReadonlyArray<OrchestrationV2AppThread> | undefined;
        } = {},
        trailingWrites: ReadonlyArray<Statement.Statement<unknown>> = [],
      ) {
        if (!importedHistory)
          yield* withSql(
            RemovalGuards.refuseRemovedTargets(
              storedEvents,
              projectionStore.isRunShownByLiveFork,
              read,
            ),
          );
        const enqueueFinalization =
          featureHooks?.prepareFinalization === undefined
            ? undefined
            : yield* featureHooks.prepareFinalization(storedEvents);
        const continuationTriggers =
          continuations === undefined ? [] : yield* continuations.prepare(storedEvents);
        const activeRuns = new Map(
          storedEvents.flatMap(({ event }) =>
            ((event.type === "run.created" && event.payload.policyWork !== undefined) ||
              event.type === "run.updated") &&
            ["preparing", "starting", "running"].includes(event.payload.status)
              ? [[event.payload.id, event.payload] as const]
              : [],
          ),
        );
        const previousRuns =
          activeRuns.size === 0
            ? []
            : yield* sql<{
                readonly run_id: RunId;
                readonly status: OrchestrationV2Run["status"];
                readonly owned: number;
              }>`SELECT run_id, status, json_type(payload_json, '$.policyWork') IS NOT NULL AS owned
          FROM orchestration_v2_projection_runs WHERE run_id IN ${sql.in([...activeRuns.keys()])}`;
        const previous = new Map(previousRuns.map((run) => [run.run_id, run]));
        // An update may omit the ownership its run keeps, so only a release in this batch ends it.
        const ownedRuns = new Set(
          previousRuns.flatMap((run) => (run.owned === 1 ? [run.run_id] : [])),
        );
        const startingPolicyRuns = new Map<RunId, OrchestrationV2Run>();
        for (const { event } of storedEvents) {
          if (event.type === "run.policy-released") ownedRuns.delete(event.payload.runId);
          if (event.type !== "run.created" && event.type !== "run.updated") continue;
          const run = event.payload;
          if (event.type === "run.created" && run.policyWork !== undefined) ownedRuns.add(run.id);
          if (
            ["preparing", "starting", "running"].includes(run.status) &&
            (run.policyWork !== undefined || ownedRuns.has(run.id)) &&
            // A late promotion may arrive after Stop has already cancelled a queued run.
            ["queued", "cancelled"].includes(previous.get(run.id)?.status ?? "queued")
          )
            startingPolicyRuns.set(run.id, run);
        }
        yield* projectionStore.applyStoredEvents(storedEvents, trailingWrites);
        // A policy-owned run leaves the queue only while its owner still holds the work.
        for (const starting of startingPolicyRuns.values()) {
          const run = yield* projectionStore.getRun(starting.threadId, starting.id);
          if (run !== undefined && ["preparing", "starting", "running"].includes(run.status)) {
            if (run.policyWork === undefined)
              return yield* new ThreadPolicyRefusal({
                threadId: starting.threadId,
                reason: "invalid-decision",
              });
            yield* projectionStore.assertThreadPolicyWork(
              run,
              yield* projectionStore.getThread(starting.threadId),
            );
          }
        }
        if (continuations !== undefined && continuationTriggers.length > 0)
          yield* continuations.capture(continuationTriggers);
        if (featureHooks?.recordHostEvents !== undefined && storedEvents.length > 0)
          yield* featureHooks.recordHostEvents(storedEvents);
        if (enqueueFinalization !== undefined) {
          yield* enqueueFinalization;
          yield* sql.afterCommit(effectOutbox.notifyAvailable());
        }
        if (featureDomains !== undefined && storedEvents.length > 0) {
          // A provider transfer can also clear the selection of a thread absent from the event.
          const owners = yield* sql<{ thread_id: ThreadId }>`
            SELECT thread_id FROM orchestration_v2_execution_evidence_changes
            WHERE sequence BETWEEN ${storedEvents[0]!.sequence} AND ${storedEvents.at(-1)!.sequence}
          `;
          yield* featureDomains.bumpCoreRevisions([
            ...projectedThreadIds(storedEvents.map(({ event }) => event)),
            ...owners.map((row) => row.thread_id),
          ]);
        }
        // Read lineage here, on the connection this transaction holds; see makeRunOutcomeRecorder.
        return { runs: yield* runOutcomes.prepare(storedEvents) };
      });

    // The events for which keepRecordedAnswer or keepNewerContextUsage reads a stored row.
    const normalizationReadsStoredRow = (
      event: OrchestrationV2DomainEvent,
      keepStoredContextUsage = false,
    ) =>
      (event.type === "provider-thread.updated" &&
        (keepStoredContextUsage || event.runId != null)) ||
      (event.type === "runtime-request.updated" &&
        event.payload.kind === "user_input" &&
        event.payload.answers === undefined) ||
      (event.type === "turn-item.updated" &&
        event.payload.type === "user_input_request" &&
        event.payload.questionAnswer === undefined);

    const needsForkCommitChecks = (event: OrchestrationV2DomainEvent, normalized: boolean) => {
      if ("projectId" in event.payload && "deletedAt" in event.payload) return true;
      switch (event.type) {
        case "thread.guest-share-updated":
          return true;
        case "message.updated":
          return event.payload.attachments.length > 0;
        case "turn-item.updated":
          return (
            ("attachments" in event.payload && (event.payload.attachments?.length ?? 0) > 0) ||
            (event.payload.type === "user_input_request" &&
              event.payload.questionAnswer?.attachmentsByQuestionId !== undefined)
          );
        case "run.created":
          return event.payload.policyWork !== undefined;
        case "run.updated":
          return (
            ["preparing", "starting", "running"].includes(event.payload.status) ||
            (!normalized &&
              ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(
                event.payload.status,
              ))
          );
        case "run.policy-released":
          return !normalized;
        default:
          return false;
      }
    };

    const canFoldOutbox = (effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>) =>
      featureHooks === undefined &&
      featureDomains === undefined &&
      !EffectOutbox.requiresEffectCoalescing(effects);

    // Prepare ordinary writes without a round trip. At submission the lane rechecks
    // both the predicted first sequence and whether the thread acquired pending work.
    const prepareWrite = Effect.fnUntraced(function* (input: {
      readonly commandId?: CommandId;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
      readonly moveTurnItemToEnd?: OrchestrationV2TurnItem["id"];
      readonly keepStoredContextUsage?: boolean;
      /** The events already went through normalizeEvents. */
      readonly normalized?: boolean;
      readonly base?: number;
    }) {
      const { events, effects = [], normalized = false } = input;
      if (
        !canFoldOutbox(effects) ||
        events.length === 0 ||
        events.some(
          (event) =>
            needsForkCommitChecks(event, normalized) ||
            ProjectionStore.projectionReadsStoredRow(event) ||
            (!normalized && normalizationReadsStoredRow(event, input.keepStoredContextUsage)),
        )
      ) {
        return undefined;
      }
      if (!normalized && events.some((event) => event.type === "turn-item.updated"))
        return undefined;
      const base = input.base ?? allocated;
      const prepared = yield* eventStore.prepareAppend({
        ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
        events,
        firstSequence: base + 1,
      });
      if (prepared === undefined) return undefined;
      const statements: Array<Statement.Statement<unknown>> = [];
      const insertIndexes: Array<number> = [];
      for (const [i, insert] of prepared.inserts.entries()) {
        const projections = yield* projectionStore.prepareProgress(
          events[i]!,
          insert.payloadJson,
          base + i + 1,
        );

        insertIndexes.push(statements.length);
        statements.push(insert.statement, ...projections);
      }
      statements.push(...(yield* effectOutbox.prepareEnqueue(effects)));
      return {
        base,
        statements,
        stored: (results: ReadonlyArray<ReadonlyArray<unknown>>) => {
          const stored = prepared.stored(insertIndexes.map((index) => results[index]!));
          allocated = base + stored.length;
          return stored;
        },
      };
    });

    // The enclosing write or commit span already traces this per-event projection merge.
    const updateRunFieldOnly = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      fieldOf: (runId: RunId) => RunField | undefined,
    ) {
      return yield* Effect.forEach(events, (event) =>
        Effect.gen(function* () {
          if (event.type !== "run.updated") return event;
          const field = fieldOf(event.payload.id);
          if (field === undefined) return event;
          const { runs } = yield* projectionStore.getThreadRecords(event.threadId, ["runs"], {
            runIds: [event.payload.id],
          });
          const current = runs[0];
          return current === undefined
            ? event
            : {
                ...event,
                payload: { ...current, [field]: event.payload[field] },
              };
        }),
      );
    });

    const progressRun = (event: OrchestrationV2DomainEvent) => {
      if (event.cleanup || needsForkCommitChecks(event, false)) return;
      if ("threadId" in event.payload && event.payload.threadId !== event.threadId) return;
      switch (event.type) {
        case "turn-item.updated":
          if (isStepNodeItem(event.payload)) return event.payload.runId;
          break;
        case "message.updated":
          if (event.payload.role === "assistant") return event.payload.runId;
          break;
        case "node.updated": {
          const node = event.payload;
          if (
            node.parentNodeId === node.rootNodeId &&
            node.rootNodeId !== null &&
            !node.countsForRun &&
            node.runtimeRequestId === null &&
            node.checkpointScopeId === null &&
            (node.kind === "tool_call" ||
              node.kind === "reasoning" ||
              node.kind === "assistant_message")
          )
            return node.runId;
          break;
        }
        case "provider-turn.updated": {
          const turn = event.payload;
          const previous = turns.get(turn.id);
          if (
            turn.status !== "running" ||
            !turn.tokenUsage ||
            turn.runAttemptId === null ||
            !previous?.tokenUsage
          )
            break;
          if (
            Equal.equals(
              {
                ...turn,
                tokenUsage: previous.tokenUsage,
                ...(turn.nativeTurnRef?.strength === "weak"
                  ? { nativeTurnRef: previous.nativeTurnRef }
                  : {}),
              },
              previous,
            )
          ) {
            return (
              event.runId ??
              Array.from(running.values()).find(
                ({ run }) => run.activeAttemptId === turn.runAttemptId,
              )?.run.id
            );
          }
          break;
        }
      }
    };
    const validateEvent = Schema.encodeEffect(OrchestrationV2DomainEvent);
    const bufferProgress = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      decoded: boolean,
    ) {
      if (progress.blocked()) yield* progress.flush();
      const prepared: Array<{
        event: OrchestrationV2DomainEvent;
        runId: RunId;
        owner: NonNullable<ReturnType<typeof running.get>>;
        claim: (() => number) | undefined;
      }> = [];
      for (const event of events) {
        const runId = progressRun(event);
        if (!runId) return;
        const owner = running.get(runId);
        if (!owner || owner.run.threadId !== event.threadId) return;
        if (!decoded) yield* validateEvent(event);
        const claim =
          event.type !== "turn-item.updated"
            ? undefined
            : yield* turnItemPositions
                .prepare(
                  TurnItemPositionStore.positionInput(event.payload, owner.run.ordinal, false),
                )
                .pipe(NodeSqliteClient.readOnly);
        prepared.push({ event, runId, owner, claim });
      }
      const result = yield* publishLane.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            if (
              progress.blocked() ||
              prepared.some(
                ({ runId, owner, event }) =>
                  running.get(runId) !== owner || progressRun(event) !== runId,
              )
            )
              return;
            const stored: OrchestrationV2StoredEvent[] = [];
            for (const { event, owner, runId, claim } of prepared) {
              if (
                event.type !== "node.updated" &&
                event.type !== "turn-item.updated" &&
                event.type !== "message.updated" &&
                event.type !== "provider-turn.updated"
              )
                continue;
              if (
                event.type === "node.updated" &&
                Equal.equals(owner.nodes.get(event.payload.id), event.payload)
              )
                continue;
              const normalized =
                event.type === "turn-item.updated" && claim
                  ? { ...event, payload: { ...event.payload, ordinal: claim() } }
                  : event;
              const record = {
                sequence: recent.allocationHead + stored.length + 1,
                commandId: null,
                event: normalized,
              };
              progress.put(record, event.type + ":" + event.payload.id, runId);
              stored.push(record);
            }
            if (stored.length) yield* publishStoredEvents(stored, { runs: [] }, true);
            return stored;
          }),
        ),
      );
      if (progress.due()) yield* progress.flush();
      return result;
    });

    type PinnedThreadPolicies = {
      readonly threadPolicyPins?: ReadonlyArray<{
        readonly threadId: ThreadId;
        readonly pin: ThreadPolicyPin;
      }>;
    };
    // Synchronous and host-owned: no plugin callback runs while a commit is being admitted.
    const checkThreadPolicyGenerations = (input: PinnedThreadPolicies) =>
      Effect.suspend(() => {
        for (const { threadId, pin } of input.threadPolicyPins ?? []) {
          if (!pin.isCurrent())
            return Effect.fail(new ThreadPolicyRefusal({ threadId, reason: "unavailable" }));
        }
        return Effect.void;
      });
    const checkThreadPolicyPins = Effect.fn("EventSink.checkThreadPolicyPins")(function* (
      input: PinnedThreadPolicies & { readonly events: ReadonlyArray<OrchestrationV2DomainEvent> },
      applied = false,
    ) {
      const read: Array<OrchestrationV2AppThread> = [];
      for (const { threadId, pin } of input.threadPolicyPins ?? []) {
        if (!pin.isCurrent())
          return yield* new ThreadPolicyRefusal({ threadId, reason: "unavailable" });
        const creation = input.events.find(
          (event) => event.type === "thread.created" && event.threadId === threadId,
        );
        if (!applied && creation?.type === "thread.created") {
          if (!sameThreadPolicy(threadPolicyOf(creation.payload), pin.binding))
            return yield* new ThreadPolicyRefusal({ threadId, reason: "stale-binding" });
          continue;
        }
        const rebind = input.events.find(
          (event) => event.type === "thread.policy-summary-bound" && event.threadId === threadId,
        );
        if (applied && rebind === undefined) continue;
        const thread = yield* projectionStore.findThread(threadId);
        if (thread !== null) read.push(thread);
        const current = thread === null ? undefined : threadPolicyOf(thread);
        const expectedRevision =
          !applied && rebind?.type === "thread.policy-summary-bound"
            ? rebind.payload.previousRevision
            : pin.binding.revision;
        if (
          thread === null ||
          thread.deletedAt !== null ||
          current === undefined ||
          (!applied && rebind?.type === "thread.policy-summary-bound"
            ? current.revision !== expectedRevision
            : !sameThreadPolicy(current, pin.binding))
        )
          return yield* new ThreadPolicyRefusal({
            threadId,
            reason: "stale-binding",
            expectedRevision,
            ...(current === undefined ? {} : { actualRevision: current.revision }),
          });
      }
      // Reads can yield while another activation closes. Recheck every generation
      // after the last read, without another asynchronous boundary in this fence.
      yield* checkThreadPolicyGenerations(input);
      return read;
    });

    const writeEffect = Effect.fn("orchestrationV2.EventSink.write")(function* (
      input: Parameters<EventSinkV2Shape["writeWithEffects"]>[0] &
        Pick<
          Parameters<EventSinkV2Shape["write"]>[0],
          | "importedOrdinals"
          | "moveTurnItemToEnd"
          | "skipUnchangedNode"
          | "importedHistory"
          | "decoded"
          | "replaceProviderSessionSequences"
        >,
      allowProgress = false,
    ) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.thread_id": input.events[0]?.threadId ?? null,
      });

      const batch = yield* CurrentProviderBatch;
      if (batch !== undefined) batch.eventCount += input.events.length;
      const event = input.events[0];
      if (
        batch === undefined &&
        input.events.length > 0 &&
        allowProgress &&
        !input.importedOrdinals &&
        input.effects.length === 0 &&
        input.onlyIf === undefined &&
        !input.moveTurnItemToEnd &&
        input.threadPolicyPins === undefined &&
        input.guardPendingRequestCancellations !== true &&
        input.commandId === undefined &&
        input.unlessNativeThreadOwned === undefined &&
        input.replaceProviderSessionSequences === undefined &&
        !input.updateDelegatedCompletionOnly &&
        !input.keepStoredContextUsage &&
        Option.isNone(yield* Effect.serviceOption(sql.transactionService))
      ) {
        const buffered = yield* bufferProgress(input.events, input.decoded === true);
        if (buffered !== undefined) {
          yield* Effect.annotateCurrentSpan("orchestration_v2.buffered_events", buffered.length);
          return buffered;
        }
      }
      if (
        batch === undefined &&
        input.onlyIf === undefined &&
        input.unlessNativeThreadOwned === undefined &&
        input.replaceProviderSessionSequences === undefined &&
        input.updateDelegatedCompletionOnly !== true &&
        input.guardPendingRequestCancellations !== true &&
        input.skipUnchangedNode !== true &&
        input.threadPolicyPins === undefined &&
        Option.isNone(yield* Effect.serviceOption(sql.transactionService))
      ) {
        const outcomes = yield* prepareKnownOutcomes(input.events);
        const prepared =
          outcomes && (yield* prepareWrite({ ...input, base: recent.allocationHead }));
        if (prepared !== undefined) {
          const result = yield* commitAtomicAndPublish(
            (batch) =>
              Effect.suspend(() =>
                allocated !== prepared.base || progress.has(projectedThreadIds(input.events))
                  ? Effect.undefined
                  : batch(prepared.statements).pipe(Effect.map(prepared.stored)),
              ),
            (stored) =>
              stored === undefined
                ? Effect.void
                : publishWrite(input.effects, stored, { runs: outcomes! }),
          );
          if (result !== undefined) return result;
        }
      }
      const { committed } = yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          if (
            input.skipUnchangedNode &&
            event?.type === "node.updated" &&
            input.events.length === 1 &&
            (yield* projectionStore.isNodeStored(event.payload))
          )
            return { committed: [], outcomes: { runs: [] } };
          if (input.onlyIf !== undefined && !(yield* input.onlyIf)) {
            return { committed: [], outcomes: { runs: [] } };
          }
          yield* checkThreadPolicyPins(input);
          // Check ownership in the same transaction that claims the native session.
          const imported = input.unlessNativeThreadOwned;
          if (imported?.nativeThreadRef != null) {
            const owners = yield* sql`
              SELECT 1
              FROM orchestration_v2_projection_provider_threads
              WHERE driver = ${imported.driver}
                AND provider_instance_id = ${imported.providerInstanceId}
                AND thread_id IS NOT ${imported.appThreadId}
                AND (
                  CASE
                    WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
                  END
                ) = ${imported.nativeThreadRef.nativeId}
              LIMIT 1
            `;
            if (owners.length > 0) return { committed: [], outcomes: { runs: [] } };
          }
          // Checkpoint capture can finish after a cohort writer reads its parent run.
          // Merge in this transaction so the event log and projection keep that completion.
          const events = input.updateDelegatedCompletionOnly
            ? yield* updateRunFieldOnly(input.events, () => "delegatedCompletion")
            : input.events;
          const guardedEvents =
            input.guardPendingRequestCancellations === true
              ? yield* guardRequestCancellations(events)
              : events;
          const normalized = input.importedOrdinals
            ? guardedEvents
            : yield* normalizeEvents(
                guardedEvents,
                input.moveTurnItemToEnd,
                input.keepStoredContextUsage,
              );
          const prepared =
            input.replaceProviderSessionSequences === undefined
              ? yield* prepareWrite({ ...input, events: normalized, normalized: true })
              : undefined;
          if (prepared !== undefined) {
            const committed = prepared.stored(yield* sql.batch(prepared.statements));
            yield* checkThreadPolicyPins(input, true);
            return { committed, outcomes: { runs: yield* runOutcomes.prepare(committed) } };
          }
          const committed = yield* append({
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
            events: normalized,
          });
          if (committed.length > 0 && input.replaceProviderSessionSequences?.length) {
            const minSeq = Math.min(...committed.map((stored) => stored.sequence));
            const threads = [...new Set(committed.map((stored) => stored.event.threadId))];
            yield* sql`
              DELETE FROM orchestration_events
              WHERE sequence IN ${sql.in(input.replaceProviderSessionSequences)}
                AND sequence < ${minSeq}
                AND aggregate_kind = 'thread'
                AND stream_id IN ${sql.in(threads)}
                AND event_type = 'provider-session.updated'
            `;
          }
          const foldOutbox = canFoldOutbox(input.effects);
          const outcomes = yield* applyStoredEvents(
            committed,
            input,
            foldOutbox ? yield* effectOutbox.prepareEnqueue(input.effects) : [],
          );
          if (!foldOutbox) yield* effectOutbox.enqueue(input.effects);
          yield* checkThreadPolicyPins(input, true);
          return { committed, outcomes };
        }).pipe(Effect.withTracerEnabled(false)),
        ({ committed, outcomes }) => publishWrite(input.effects, committed, outcomes),
        "background",
        input.threadPolicyPins === undefined
          ? undefined
          : () => checkThreadPolicyGenerations(input),
      );
      return committed;
    });

    const cancelUnsettledEffects = (threadId: ThreadId, cancellation?: EffectCancellation) =>
      cancellation === undefined
        ? Effect.succeed([])
        : effectOutbox.cancelUnsettled({ threadId, ...cancellation });

    const steerEvents = Effect.fnUntraced(function* (
      item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
      transition: SteerTransition,
    ) {
      if (item.runId === null) return [];
      const { signal } = transition;
      const { runId, threadId } = item;
      const now = yield* DateTime.now;
      const updates = steerUpdates(item, signal, now);
      if (updates.length === 0) return [];
      const run = yield* projectionStore.getRun(threadId, runId);
      if (
        transition.signal === "offer" &&
        (!run ||
          !mayClaimSteer(
            { active: isActiveRun(run), activeAttemptId: run.activeAttemptId },
            transition.attemptId,
          ))
      )
        return [];
      return yield* Effect.forEach(updates, (payload) =>
        Effect.gen(function* () {
          return {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            ...(run === undefined ? {} : { providerInstanceId: run.providerInstanceId }),
            occurredAt: now,
            payload,
          } satisfies OrchestrationV2DomainEvent;
        }),
      );
    });

    // Read the live item on the writer. An older offer, receipt or failure cannot settle a
    // message that Stop already reported or a different turn now owns.
    const updateSteer = Effect.fn("orchestrationV2.EventSink.updateSteer")(function* (
      input: Parameters<EventSinkV2Shape["updateSteer"]>[0],
    ) {
      const { threadId, messageId, signal } = input;
      const result = yield* commitThenPublish(
        [threadId],
        Effect.gen(function* () {
          const item = yield* projectionStore.getTurnItem({
            threadId,
            itemId: idAllocator.derive.userTurnItem({ messageId }),
          });
          if (
            item?.type !== "user_message" ||
            item.providerTurnId !== input.providerTurnId ||
            !isPendingSteer(item)
          )
            return;
          const decision = decideSteer(item, signal);
          const events = yield* normalizeEvents(yield* steerEvents(item, input));
          const storedEvents = events.length === 0 ? [] : yield* append({ events });
          const outcomes = yield* applyStoredEvents(storedEvents);
          return { decision, storedEvents, outcomes };
        }),
        (result) =>
          result === undefined
            ? Effect.void
            : publishStoredEvents(result.storedEvents, result.outcomes),
        "background",
      );
      return result?.decision === "offer" && result.storedEvents.length > 0;
    });

    const closeSteers = Effect.fnUntraced(function* (
      threadId: ThreadId,
      signal: "end" | "stop" | "archive" | undefined,
      runId?: RunId,
      dropped?: ReadonlyArray<MessageId>,
    ) {
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message"],
        turnItemStatuses: ["pending"],
        ...(runId === undefined ? {} : { turnItemRunIds: [runId] }),
      });
      const events: Array<OrchestrationV2DomainEvent> = [];
      for (const item of turnItems) {
        if (item.type !== "user_message") continue;
        const ending = closingSignal(item.messageId, signal, dropped);
        if (ending !== undefined) events.push(...(yield* steerEvents(item, { signal: ending })));
      }
      return events;
    });

    const settleSteersAfterProcessLoss = Effect.fn(
      "orchestrationV2.EventSink.settleSteersAfterProcessLoss",
    )(function* (input: Parameters<EventSinkV2Shape["settleSteersAfterProcessLoss"]>[0]) {
      const { cancelledEffectIds } = yield* commitThenPublish(
        [input.threadId],
        Effect.gen(function* () {
          const { threadId } = input;
          const updates = yield* closeSteers(threadId, PROCESS_LOSS_SIGNAL);
          for (const { request, attemptCount } of yield* effectOutbox.listUnsettledSteers(
            threadId,
          )) {
            if (request.type !== "provider-turn.steer") continue;
            const item = yield* projectionStore.getTurnItem({
              threadId,
              itemId: idAllocator.derive.userTurnItem({ messageId: request.messageId }),
            });
            if (item?.type !== "user_message") continue;
            const signal = legacySteerSignal({
              status: item.status,
              steerUnsent: item.steerUnsent,
              sameProviderTurn: item.providerTurnId === request.providerTurnId,
              completedLater:
                item.completedAt !== null &&
                item.startedAt !== null &&
                DateTime.isGreaterThan(item.completedAt, item.startedAt),
              attemptCount,
            });
            if (signal === undefined) continue;
            updates.push(
              ...(yield* steerEvents(
                { ...item, status: "pending", completedAt: null },
                { signal },
              )),
            );
          }
          const events = yield* normalizeEvents(updates);
          const storedEvents = events.length === 0 ? [] : yield* append({ events });
          const outcomes = yield* applyStoredEvents(storedEvents);
          const cancelledEffectIds = yield* effectOutbox.cancelUnsettled({
            threadId: input.threadId,
            effectTypes: ["provider-turn.steer"],
            reason: input.reason,
            preservePolicyAdmission: true,
          });
          return { storedEvents, outcomes, cancelledEffectIds };
        }),
        ({ storedEvents, outcomes, cancelledEffectIds }) =>
          effectOutbox
            .signalCancellations(cancelledEffectIds)
            .pipe(Effect.andThen(publishStoredEvents(storedEvents, outcomes))),
        "background",
      );
      return cancelledEffectIds.length;
    });

    const writeIfRunCurrentEffect = Effect.fn("orchestrationV2.EventSink.writeIfRunCurrent")(
      function* (input: Parameters<EventSinkV2Shape["writeIfRunCurrent"]>[0]) {
        yield* Effect.annotateCurrentSpan({
          "orchestration_v2.command_id": input.commandId ?? null,
          "orchestration_v2.event_count": input.events.length,
          "orchestration_v2.run_id": input.runId,
          "orchestration_v2.thread_id": input.threadId,
        });

        const write = commitThenPublish(
          [input.threadId, ...projectedThreadIds(input.events)],
          Effect.gen(function* () {
            const runQuery = sql<{
              readonly status: string;
              readonly active_attempt_id: string | null;
            }>`
              SELECT
                status,
                json_extract(payload_json, '$.activeAttemptId') AS active_attempt_id
              FROM orchestration_v2_projection_runs
              WHERE run_id = ${input.runId}
                AND thread_id = ${input.threadId}
              LIMIT 1
            `;
            const guardQueries: Array<Statement.Statement<unknown>> = [runQuery];
            let interruptIdx = -1;
            if (input.unlessInterruptRequested !== undefined) {
              const { requestId, resultId } = input.unlessInterruptRequested;
              interruptIdx = guardQueries.length;
              guardQueries.push(sql<{ readonly pending: number }>`
                SELECT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId} AND turn_item_id = ${requestId} AND status <> 'cancelled'
                ) AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId} AND turn_item_id = ${resultId} AND status <> 'cancelled'
                ) AS pending
              `);
            }
            let turnsIdx = -1;
            if (input.whileProviderTurnsStopped !== undefined) {
              turnsIdx = guardQueries.length;
              guardQueries.push(sql`
                SELECT 1
                FROM orchestration_v2_projection_provider_turns
                WHERE provider_turn_id IN ${sql.in(input.whileProviderTurnsStopped)}
                  AND status NOT IN ('cancelled', 'interrupted')
                LIMIT 1
              `);
            }
            const guardResults =
              guardQueries.length === 1 ? [yield* runQuery] : yield* sql.batch(guardQueries);
            const current = (
              guardResults[0] as ReadonlyArray<{
                readonly status: string;
                readonly active_attempt_id: string | null;
              }>
            )[0];
            if (
              current === undefined ||
              current.status !== input.expectedStatus ||
              current.active_attempt_id !== input.activeAttemptId
            ) {
              return {
                committed: false as const,
                storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
              };
            }
            if (interruptIdx !== -1) {
              const pending = guardResults[interruptIdx] as ReadonlyArray<{
                readonly pending: number;
              }>;
              if (pending[0]?.pending === 1) {
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                };
              }
            }
            if (turnsIdx !== -1 && input.whileProviderTurnsStopped !== undefined) {
              const reported = guardResults[turnsIdx] as ReadonlyArray<unknown>;
              const reports =
                reported.length > 0 ? [] : pendingTurnReports(input.whileProviderTurnsStopped);
              if (reported.length > 0 || reports.length > 0) {
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                  reports,
                };
              }
            }

            const requested =
              input.keepEndedProviderTurns === true
                ? yield* Effect.filter(input.events, (event) =>
                    event.type === "provider-turn.updated"
                      ? Effect.map(isStoredProviderTurnEnded(event.payload.id), (ended) => !ended)
                      : Effect.succeed(true),
                  )
                : input.events;
            const events =
              input.expectedStatus === "starting" || input.loadedFromBackgroundTasks !== undefined
                ? yield* Effect.forEach(requested, (event) =>
                    keepStoredBackgroundTasks(event, input.loadedFromBackgroundTasks),
                  )
                : requested;
            // The running boundary precedes provider I/O. A pending attempt with no
            // native evidence can be ended here; an in-flight start must retain its
            // exact cleanup obligation until its native turn is known.
            let cancelledStarts: ReadonlyArray<string> = [];
            if (input.cancelUnstartedRun === true) {
              const unstarted = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_runs AS run
                JOIN orchestration_v2_projection_run_attempts AS attempt
                  ON attempt.thread_id = run.thread_id AND attempt.run_id = run.run_id
                  AND attempt.attempt_id = json_extract(run.payload_json, '$.activeAttemptId')
                WHERE run.thread_id = ${input.threadId} AND run.run_id = ${input.runId}
                  AND run.status IN ('preparing', 'starting')
                  AND ${isBeforeProviderStart(sql, { runningAttemptsAreEvidence: true })}
              `;
              if (unstarted.length === 0)
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                };
              cancelledStarts = yield* effectOutbox.cancelUnsettled({
                threadId: input.threadId,
                providerStartRunId: input.runId,
                reason: "Owned execution stopped before provider start.",
              });
            }

            const failed = failedRunSteerSignal(input.cancelUnsettledEffects?.effectTypes);
            const lostSteers =
              failed || input.droppedSteerMessageIds?.length
                ? yield* closeSteers(
                    input.threadId,
                    failed,
                    input.runId,
                    input.droppedSteerMessageIds,
                  )
                : [];
            const normalized = yield* normalizeEvents(
              [
                ...(input.guardPendingRequestCancellations === true
                  ? yield* guardRequestCancellations(events)
                  : events),
                ...lostSteers,
              ],
              undefined,
              input.keepStoredContextUsage,
            );
            const prepared =
              input.cancelUnsettledEffects === undefined
                ? yield* prepareWrite({
                    ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                    events: normalized,
                    effects: input.effects ?? [],
                    normalized: true,
                  })
                : undefined;
            if (prepared !== undefined) {
              const storedEvents = prepared.stored(yield* sql.batch(prepared.statements));
              return {
                committed: true as const,
                storedEvents,
                outcomes: { runs: yield* runOutcomes.prepare(storedEvents) },
                cancelledEffectIds: cancelledStarts,
              };
            }
            const storedEvents = yield* append({
              ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
              events: normalized,
            });
            const effects = input.effects ?? [];
            const foldOutbox = input.cancelUnsettledEffects === undefined && canFoldOutbox(effects);
            const outcomes = yield* applyStoredEvents(
              storedEvents,
              {},
              foldOutbox ? yield* effectOutbox.prepareEnqueue(effects) : [],
            );
            const cancelledEffectIds = [
              ...cancelledStarts,
              ...(yield* cancelUnsettledEffects(input.threadId, input.cancelUnsettledEffects)),
            ];
            if (!foldOutbox) yield* effectOutbox.enqueue(effects);
            return { committed: true as const, storedEvents, outcomes, cancelledEffectIds };
          }),
          (result) =>
            Effect.gen(function* () {
              if (!result.committed) return;
              if (result.cancelledEffectIds.length > 0) {
                yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
              }
              if (input.effects !== undefined && input.effects.length > 0) {
                yield* effectOutbox.notifyAvailable(
                  EffectOutbox.lanesForEffects(input.effects),
                  input.effects.length,
                );
              }
              yield* publishStoredEvents(result.storedEvents, result.outcomes);
            }),
          "background",
          input.contextTransition === undefined
            ? undefined
            : (result) =>
                Effect.suspend(() =>
                  !result.committed || input.contextTransition!.isGenerationCurrent()
                    ? Effect.void
                    : Effect.fail(new EventSinkWriteError({ eventCount: input.events.length })),
                ),
          input.events.some(
            (event) =>
              event.type === "run.updated" &&
              event.payload.status === "completed" &&
              event.payload.id === input.runId,
          )
            ? input.runId
            : undefined,
          input.contextTransition?.isCurrent.pipe(
            Effect.map((current) =>
              current
                ? undefined
                : {
                    committed: false as const,
                    storedEvents: [],
                  },
            ),
          ),
        );
        // A completion needs this same writer. Outside the transaction wait for just one
        // report, since a second subscriber may still be processing a copy of the same event.
        let result = yield* write;
        while (result.reports?.length) {
          yield* Effect.raceAll(result.reports);
          result = yield* write;
        }
        return result;
      },
    );

    // The enclosing write span already traces this ownership check.
    const rosterBeforeNewerTurn = Effect.fnUntraced(function* (
      input: Parameters<EventSinkV2Shape["writeIfProviderThreadOwner"]>[0],
    ): Effect.fn.Return<ReadonlyArray<OrchestrationV2DomainEvent>, unknown> {
      const waiting = yield* sql`
        SELECT 1
        FROM orchestration_v2_projection_provider_threads p
        JOIN orchestration_v2_projection_runs r
          ON r.thread_id = p.thread_id
         AND r.ordinal = p.last_run_ordinal
        WHERE p.provider_thread_id = ${input.providerThreadId}
          AND p.last_run_ordinal > ${input.expectedLastRunOrdinal}
          AND NOT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_provider_turns t
            WHERE t.run_attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
          )
        LIMIT 1
      `;
      if (waiting.length === 0) return [];
      const stored = yield* readStoredProviderThread(input.providerThreadId);
      if (stored === undefined) return [];
      return input.events.flatMap((event) =>
        event.type === "provider-thread.updated" && event.payload.id === stored.id
          ? [
              {
                ...event,
                payload: {
                  ...stored,
                  pendingBackgroundTasks: event.payload.pendingBackgroundTasks,
                  updatedAt: event.payload.updatedAt,
                },
              },
            ]
          : [],
      );
    });

    const writeIfProviderThreadOwnerEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadOwner",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadOwner"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.providerThreadId,
        "orchestration_v2.run_id": input.runId,
        "orchestration_v2.active_attempt_id": input.activeAttemptId,
        "orchestration_v2.expected_last_run_ordinal": input.expectedLastRunOrdinal,
      });

      return yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          const rows = yield* sql<{
            readonly active_attempt_id: string | null;
            readonly last_run_ordinal: number | null;
          }>`
            SELECT
              json_extract(r.payload_json, '$.activeAttemptId') AS active_attempt_id,
              p.last_run_ordinal
            FROM orchestration_v2_projection_provider_threads p
            JOIN orchestration_v2_projection_runs r
              ON r.run_id = ${input.runId}
             AND r.thread_id = p.thread_id
            WHERE p.provider_thread_id = ${input.providerThreadId}
            LIMIT 1
          `;
          const current = rows[0];
          const owned =
            current !== undefined && current.active_attempt_id === input.activeAttemptId;
          const events = !owned
            ? []
            : current.last_run_ordinal === input.expectedLastRunOrdinal
              ? input.events
              : yield* rosterBeforeNewerTurn(input);
          if (events.length === 0) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(
            input.guardPendingRequestCancellations === true
              ? yield* guardRequestCancellations(events)
              : events,
          );
          const storedEvents = yield* append({
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
            events: normalized,
          });
          const outcomes = yield* applyStoredEvents(storedEvents);
          return { committed: true as const, storedEvents, outcomes };
        }),
        (result) =>
          result.committed
            ? publishStoredEvents(result.storedEvents, result.outcomes)
            : Effect.void,
      );
    });

    // Appends the events only if the stored payload still matches, in one transaction.
    const writeIfStoredPayloadMatches = <E>(
      readStoredPayload: Effect.Effect<ReadonlyArray<{ readonly payload_json: string }>, E>,
      expectedJson: string,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      matchesWithDefaults?: (stored: string, expected: string) => boolean,
    ) =>
      commitThenPublish(
        projectedThreadIds(events),
        Effect.gen(function* () {
          const rows = yield* readStoredPayload;
          const stored = rows[0]?.payload_json;
          if (
            stored === undefined ||
            (stored !== expectedJson && !matchesWithDefaults?.(stored, expectedJson))
          ) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(events);
          const storedEvents = yield* append({ events: normalized });
          const outcomes = yield* applyStoredEvents(storedEvents);
          return { committed: true as const, storedEvents, outcomes };
        }),
        (result) =>
          result.committed
            ? publishStoredEvents(result.storedEvents, result.outcomes)
            : Effect.void,
      );

    const writeIfProviderThreadUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeProviderThreadPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
        matchesProviderThreadWithDefaults,
      );
    });

    const writeIfTurnItemUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfTurnItemUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfTurnItemUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.turn_item_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeTurnItemPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    const writeIfSubagentUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfSubagentUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfSubagentUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.subagent_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeSubagentPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_subagents
          WHERE subagent_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    // Matches the whole message: another constraint, or a trigger's error, is a failed command.
    const isCommandIdTaken = ({ reason }: SqlError.SqlError) =>
      (reason.cause as { readonly message?: unknown } | undefined)?.message ===
      "UNIQUE constraint failed: orchestration_command_receipts.command_id";

    const existingCommandResult =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (commandId: CommandId) {
        const existing = yield* commandReceipts.getByCommandId(commandId);
        if (Option.isNone(existing)) {
          const projectExisting = yield* commandReceipts.getProjectByCommandId(commandId);
          if (Option.isSome(projectExisting)) {
            return yield* Effect.fail(
              `Command ${commandId} was already used by a project command.` as const,
            );
          }
          return yield* Effect.die(
            new Error(`Command receipt ${commandId} disappeared during its transaction.`),
          );
        }
        const storedEvents = yield* eventStore.readByCommandId({ commandId }).pipe(
          Stream.runCollect,
          Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
        );
        return { receipt: existing.value, storedEvents };
      });

    const captureDelegatedStopScope = Effect.fn("EventSink.captureDelegatedStopScope")(function* (
      rootThreadId: ThreadId,
      settledThreadIds: ReadonlySet<ThreadId>,
      requestedAt: DateTime.Utc,
    ) {
      const modeLimit = yield* DispatchModeLimit;
      const taskIds = new Set<NodeId>();
      const threads: Array<DelegatedStopScope["threads"][number]> = [];
      const policyWork: Array<PolicyWorkStopTarget> = [];
      const stopSources = new Map<RunId, OrchestrationV2Run>();
      const policySources = new Set<RunId>();
      const policyDescendantTaskIds = new Set<NodeId>();
      const pendingChildSources = new Set<RunId>();
      const visited = new Map<ThreadId, Set<RunId> | null>();
      const capturedRuns = new Set<RunId>();
      const pending: Array<{
        readonly threadId: ThreadId;
        readonly runIds?: ReadonlyArray<RunId>;
      }> = [{ threadId: rootThreadId }];
      for (let index = 0; index < pending.length; index++) {
        const next = pending[index]!;
        const previous = visited.get(next.threadId);
        if (previous === null) continue;
        const runIds = next.runIds?.filter((runId) => !previous?.has(runId));
        if (runIds?.length === 0) continue;
        visited.set(
          next.threadId,
          runIds === undefined ? null : new Set([...(previous ?? []), ...runIds]),
        );
        const thread = yield* projectionStore.findThread(next.threadId);
        if (thread === null || thread.deletedAt !== null) continue;
        if (modeLimit !== undefined) {
          const exceeded = exceededDispatchModeLimit(modeLimit, thread);
          if (exceeded !== undefined) {
            if (modeLimit.refused !== undefined)
              yield* Ref.set(modeLimit.refused, {
                threadId: thread.id,
                mode: exceeded,
                runtimeMode: thread.runtimeMode,
                interactionMode: thread.interactionMode,
              });
            return yield* new ThreadPolicyOperationError({ code: "forbidden" });
          }
        }
        const records = yield* projectionStore
          .getThreadRecords(next.threadId, ["runs", "subagents"], {
            runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
            includeLatestRun: true,
          })
          .pipe(
            Effect.catchTags({
              ProjectionStoreReadError: (error) =>
                next.threadId !== rootThreadId &&
                runIds === undefined &&
                Schema.isSchemaError(error.cause)
                  ? Effect.logWarning("Skipping unreadable delegated child during Stop", {
                      threadId: next.threadId,
                    })
                  : Effect.fail(error),
            }),
          );
        if (!records) continue;
        const settled = runIds === undefined && settledThreadIds.has(next.threadId);
        const capturedSources = new Map(records.runs.map((run) => [run.id, run]));
        if (next.threadId !== rootThreadId) {
          // Ordinary children own their Stop event. The pending scope closes
          // delegation while the outbox walk is in flight. A settled child is closed already.
          if (runIds === undefined) {
            const executed = yield* projectionStore.getThreadRecords(next.threadId, ["runs"], {
              runStatuses: [],
              includeLatestExecutedRun: true,
            });
            for (const run of executed.runs) capturedSources.set(run.id, run);
            const sourceId = (yield* projectionStore.getThreadShell(next.threadId))?.latestRunId;
            if (sourceId != null) {
              const source = yield* projectionStore.getRun(next.threadId, sourceId);
              if (source !== undefined) capturedSources.set(source.id, source);
            }
            if (!settled) {
              for (const runId of capturedSources.keys()) pendingChildSources.add(runId);
              if (sourceId != null) pendingChildSources.add(sourceId);
            }
            for (const run of remoteFollowUpSources(settled, records.subagents, [
              ...records.runs,
              ...executed.runs,
            ]))
              stopSources.set(run.id, run);
          } else {
            const owned = yield* projectionStore.getThreadRecords(next.threadId, ["runs"], {
              runIds,
            });
            for (const run of owned.runs) stopSources.set(run.id, run);
          }
        }
        if (previous === undefined)
          threads.push({
            threadId: next.threadId,
            lastRunOrdinal: records.runs.reduce(
              (ordinal, run) => Math.max(ordinal, run.ordinal),
              0,
            ),
            runs: Array.from(capturedSources.values(), (run) => ({
              runId: run.id,
              attemptId: run.activeAttemptId,
            })),
            ...(settled ? { settled: true as const } : {}),
          });
        const policyChildren = new Set(
          records.subagents.flatMap((task) =>
            task.policyOwnership !== undefined && task.childThreadId !== null
              ? [task.childThreadId]
              : [],
          ),
        );
        const currentChildren = new Set(
          yield* projectionStore.listAppOwnedChildThreadIds(next.threadId, requestedAt),
        );
        if (runIds === undefined) {
          for (const threadId of currentChildren)
            if (!policyChildren.has(threadId)) pending.push({ threadId });
        }
        for (const task of records.subagents) {
          if (runIds !== undefined && (task.runId === null || !runIds.includes(task.runId)))
            continue;
          if (task.origin !== "app_owned") continue;
          if (task.childThreadId !== null && !currentChildren.has(task.childThreadId)) continue;
          if (task.policyOwnership === undefined) {
            if (task.childThreadId !== null && policyChildren.has(task.childThreadId)) continue;
            if (runIds === undefined || task.childThreadId === null) {
              taskIds.add(task.id);
              continue;
            }
            policyDescendantTaskIds.add(task.id);
          }
          if (task.childThreadId === null || task.runId === null) continue;
          const child = yield* projectionStore.findThread(task.childThreadId);
          if (child === null || child.deletedAt !== null) continue;
          const records = yield* projectionStore.getThreadRecords(
            task.childThreadId,
            ["runs", "messages"],
            { messageRoles: ["user"] },
          );
          const taskRuns = policyChildRuns(records, task);
          const personal = personalRunIds(records);
          // A turn a person wrote in keeps running, with everything it started.
          const owned = taskRuns.filter((run) => !personal.has(run.id));
          for (const run of owned) policySources.add(run.id);
          for (const run of owned) {
            if (
              run.policyWork === undefined ||
              capturedRuns.has(run.id) ||
              !["queued", "preparing", "starting", "running", "waiting"].includes(run.status)
            )
              continue;
            capturedRuns.add(run.id);
            const turns =
              run.activeAttemptId === null
                ? []
                : (yield* projectionStore.getThreadRecords(task.childThreadId, ["providerTurns"], {
                    providerTurnAttemptIds: [run.activeAttemptId],
                    providerTurnStatuses: ["running"],
                    providerTurnLimit: 2,
                  })).providerTurns;
            policyWork.push({
              parentThreadId: next.threadId,
              childThreadId: task.childThreadId,
              runId: run.id,
              messageId: run.userMessageId,
              policyWork: run.policyWork,
              attemptId: run.activeAttemptId,
              providerTurnId: turns.length === 1 ? turns[0]!.id : null,
            });
          }
          // Descendants belong to the captured executions, not to later user runs
          // that happen to reuse this same child thread.
          if (owned.length > 0) {
            pending.push({ threadId: task.childThreadId, runIds: owned.map((run) => run.id) });
          } else if (taskRuns.length > 0 && !visited.has(task.childThreadId)) {
            // Cleanup still tells the parent why this child keeps running.
            threads.push({
              threadId: task.childThreadId,
              lastRunOrdinal: Math.max(0, ...records.runs.map((run) => run.ordinal)),
              runs: records.runs.map((run) => ({ runId: run.id, attemptId: run.activeAttemptId })),
            });
          }
        }
      }
      return {
        scope: {
          taskIds: [...taskIds],
          threads,
          policyWork,
          ...(policyDescendantTaskIds.size === 0
            ? {}
            : { policyDescendantTaskIds: [...policyDescendantTaskIds] }),
          ...(pendingChildSources.size === 0
            ? {}
            : { pendingChildSources: [...pendingChildSources] }),
        } satisfies DelegatedStopScope,
        stopSources: Array.from(stopSources.values(), (run) => ({
          run,
          policy: policySources.has(run.id),
        })),
        modeLimit,
      };
    });

    const delegatedStopMarkers = Effect.fn("EventSink.delegatedStopMarkers")(function* (
      input: Parameters<EventSinkV2Shape["commitCommand"]>[0],
      sources: ReadonlyArray<{ readonly run: OrchestrationV2Run; readonly policy: boolean }>,
    ) {
      const request = input.effects.find(
        (effect) => effect.request.type === "delegated-tasks.stop",
      )?.request;
      const { reason, stoppedBy } =
        request?.type === "delegated-tasks.stop"
          ? request
          : { reason: undefined, stoppedBy: undefined };
      const markers: Array<OrchestrationV2DomainEvent> = [];
      const planned = new Set(
        input.events.flatMap((event) =>
          event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request"
            ? [event.payload.runId]
            : [],
        ),
      );
      const ordinals = new Map<ThreadId, number>();
      for (const { run, policy } of sources) {
        if (
          planned.has(run.id) ||
          (yield* projectionStore.hasRunInterruptRequest(run.threadId, run.id))
        )
          continue;
        const ordinal =
          ordinals.get(run.threadId) ??
          (yield* projectionStore.getNextTurnItemOrdinal(run.threadId));
        ordinals.set(run.threadId, ordinal + 1);
        // This is an admission fence, not fabricated native completion evidence.
        // It survives plugin unloading and closes late tool calls before cleanup runs.
        markers.push({
          id: yield* idAllocator.allocate.event({
            threadId: run.threadId,
            commandId: input.commandId,
          }),
          type: "turn-item.updated",
          threadId: run.threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          ...(policy ? {} : { cleanup: true as const }),
          occurredAt: input.acceptedAt,
          payload: {
            id: idAllocator.derive.runSignalTurnItem({
              runId: run.id,
              signal: "interrupt-request",
            }),
            threadId: run.threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: "Interrupt requested",
            startedAt: input.acceptedAt,
            completedAt: input.acceptedAt,
            updatedAt: input.acceptedAt,
            type: "run_interrupt_request",
            message: reason ?? "Stopped with its parent.",
            ...(stoppedBy === undefined ? {} : { stoppedBy }),
            // A wake that arrives before the child's interrupt lands must not start it again.
            ...(policy ? { stopsThread: true as const } : {}),
          },
        });
      }
      return markers;
    });

    const assertDelegatedTaskAdmission = Effect.fn("EventSink.assertDelegatedTaskAdmission")(
      function* (input: Parameters<EventSinkV2Shape["commitCommand"]>[0]) {
        const createdChildren = new Set(
          input.events.flatMap((event) =>
            event.type === "thread.created" ? [event.threadId] : [],
          ),
        );
        for (const event of input.events) {
          if (event.type !== "subagent.updated") continue;
          const task = event.payload;
          if (
            task.origin !== "app_owned" ||
            task.runId === null ||
            (input.commandType !== "delegated_task.request" &&
              input.commandType !== "delegated_task.remote.request" &&
              (task.childThreadId === null || !createdChildren.has(task.childThreadId)))
          )
            continue;
          // User follow-ups create task metadata for an existing child. They are
          // separate intake, not fresh delegation from the historical source run.
          const existing = yield* sql`
            SELECT 1 FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${event.threadId} AND subagent_id = ${task.id} LIMIT 1
          `;
          if (existing.length > 0) continue;
          const pendingStop = yield* sql`
            SELECT 1 FROM orchestration_v2_effect_outbox AS effect
            -- A cleanup that gave up never marked its sources, so it keeps them closed. A workspace
            -- retry gives the run a new attempt, which that Stop does not cover.
            WHERE effect.status IN ('pending', 'running', 'failed')
              AND effect.effect_type = 'delegated-tasks.stop'
              AND EXISTS (
                SELECT 1 FROM json_each(effect.payload_json, '$.scope.pendingChildSources')
                WHERE value = ${task.runId}
              )
              AND NOT EXISTS (
                SELECT 1 FROM json_each(effect.payload_json, '$.scope.threads') AS captured,
                  json_each(captured.value, '$.runs') AS source
                JOIN orchestration_v2_projection_runs AS run ON run.run_id = ${task.runId}
                WHERE json_extract(source.value, '$.runId') = run.run_id
                  AND json_extract(source.value, '$.attemptId')
                    IS NOT json_extract(run.payload_json, '$.activeAttemptId')
              )
            LIMIT 1
          `;
          const stoppedInPlan = input.events.some(
            (candidate) =>
              candidate.type === "turn-item.updated" &&
              candidate.threadId === event.threadId &&
              candidate.payload.type === "run_interrupt_request" &&
              candidate.payload.runId === task.runId,
          );
          if (
            pendingStop.length > 0 ||
            stoppedInPlan ||
            (!createdChildren.has(event.threadId) &&
              (yield* projectionStore.hasRunInterruptRequest(event.threadId, task.runId)))
          )
            return yield* new ThreadPolicyRefusal({
              threadId: event.threadId,
              reason: "stale-decision",
            });
        }
      },
    );

    const admitPolicyRequest = Effect.fn("EventSink.admitPolicyRequest")(function* (input: {
      readonly policyRequest?: ThreadPolicyRebindRequest;
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
      readonly commandType: string;
    }) {
      const request = input.policyRequest;
      if (request === undefined) {
        if (input.commandType === "thread.policy.rebind")
          return yield* new ThreadPolicyOperationError({ code: "invalid-scope" });
        return;
      }
      if (
        input.commandType !== "thread.policy.rebind" ||
        input.commandId !== request.commandId ||
        input.threadId !== request.scope.threadId
      )
        return yield* new ThreadPolicyOperationError({ code: "command-conflict" });
      yield* commandReceipts.assertPolicyScope(request.scope);
    });

    const commitCommandEffect = Effect.fn("orchestrationV2.EventSink.commitCommand")(function* (
      input: Parameters<EventSinkV2Shape["commitCommand"]>[0],
    ) {
      // An ordinary Stop carries no provider thread, so it still commits in one batch.
      const keepsStoredGoal =
        (input.commandType === "thread.background-work.settle" ||
          input.commandType === "run.interrupt" ||
          input.commandType === "thread.stop") &&
        input.events.some((event) => event.type === "provider-thread.updated");
      if (
        input.commandType !== "thread.fork" &&
        input.commandType !== "thread.merge_back" &&
        input.commandType !== "thread.background-work.settle" &&
        input.commandType !== "thread.policy.rebind" &&
        input.commandType !== "thread.stop" &&
        input.commandType !== "thread.delete" &&
        input.commandType !== "run.interrupt" &&
        input.policyRequest === undefined &&
        input.approvalProposal === undefined &&
        input.approvalResolution === undefined &&
        input.approvalExpiryScope === undefined &&
        input.domainPlan === undefined &&
        input.continuation === undefined &&
        input.threadPolicyPins === undefined &&
        input.settledChildren === undefined &&
        !keepsStoredGoal &&
        input.updateDelegatedCompletionOnlyRunId === undefined &&
        input.runFieldUpdates === undefined &&
        input.unlessGroupShared === undefined &&
        input.cancelUnsettledEffects === undefined &&
        !input.events.some(
          (event) =>
            event.type === "thread.archived" ||
            event.type === "thread.deleted" ||
            (event.type === "subagent.updated" && event.payload.origin === "app_owned") ||
            (event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request"),
        ) &&
        (yield* AgentRequest.Current) === undefined &&
        (yield* CurrentProviderBatch) === undefined &&
        Option.isNone(yield* Effect.serviceOption(sql.transactionService))
      ) {
        const outcomes = yield* prepareKnownOutcomes(input.events);
        const prepared =
          outcomes &&
          (yield* prepareWrite({
            base: recent.allocationHead,
            commandId: input.commandId,
            events: input.events,
            effects: input.effects,
          }));
        if (prepared !== undefined) {
          const reserved: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          };
          const { reserve, settle } = commandReceipts.prepareCommit(reserved);
          const storedEvents = yield* commitAtomicAndPublish(
            (batch) =>
              Effect.suspend(() =>
                allocated !== prepared.base ||
                progress.has([input.threadId, ...projectedThreadIds(input.events)])
                  ? Effect.succeed(null)
                  : batch([reserve, ...prepared.statements, settle]).pipe(
                      Effect.map((results) => prepared.stored(results.slice(1))),
                      Effect.catchIf(isCommandIdTaken, () => Effect.undefined),
                    ),
              ),
            (stored) =>
              stored == null
                ? Effect.void
                : publishWrite(input.effects, stored, { runs: outcomes! }),
          );
          if (storedEvents !== null) {
            if (storedEvents !== undefined) {
              return {
                receipt: { ...reserved, resultSequence: storedEvents.at(-1)!.sequence },
                storedEvents,
                committed: true,
                cancelledEffectIds: [],
              };
            }
            const existing = yield* sql
              .withTransaction(existingCommandResult(input.commandId))
              .pipe(NodeSqliteClient.readOnly);
            return {
              receipt: existing.receipt,
              storedEvents: existing.storedEvents,
              committed: false,
              cancelledEffectIds: [],
            };
          }
        }
      }
      let approvedExpiresAt: string | undefined;
      const result = yield* commitThenPublish(
        [
          input.threadId,
          ...projectedThreadIds(input.events),
          ...(input.domainPlan?.write.coreRevisions.map((entry) => entry.threadId) ?? []),
          ...(input.approvalProposal?.plan.write.coreRevisions.map((entry) => entry.threadId) ??
            []),
        ],
        Effect.gen(function* () {
          const resolution = input.approvalResolution;
          if (resolution !== undefined) {
            if (
              approvals === undefined ||
              input.continuation !== undefined ||
              input.commandType !== "thread.policy.approval.respond" ||
              input.commandId !== resolution.request.commandId ||
              input.threadId !== resolution.request.scope.threadId
            )
              return yield* new ThreadPolicyOperationError({ code: "invalid-input" });
            yield* commandReceipts.assertPolicyScope(resolution.request.scope);
            yield* approvals.recoverResponse(resolution.request, resolution.principal);
          }
          yield* admitPolicyRequest(input);
          const reserved = yield* commandReceipts.insertIfAbsent({
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          });
          if (!reserved) {
            if (
              resolution !== undefined &&
              (approvals === undefined ||
                (yield* approvals.recoverResponse(resolution.request, resolution.principal)) ===
                  null)
            )
              return yield* new ThreadPolicyOperationError({ code: "command-conflict" });
            if (input.policyRequest !== undefined)
              yield* commandReceipts.recoverPolicyCommand(input.policyRequest);
            const existing = yield* existingCommandResult(input.commandId);
            if (input.approvalProposal !== undefined) {
              const proposal = input.approvalProposal.record;
              const stored =
                approvals === undefined
                  ? null
                  : yield* approvals.getBySourceCommandId(input.commandId);
              const sourceMatches = yield* Effect.try({
                try: () => {
                  if (
                    stored === null ||
                    existing.receipt.threadId !== input.threadId ||
                    existing.receipt.commandType !== input.commandType ||
                    proposal.sourceCommandId !== input.commandId ||
                    proposal.scope.threadId !== input.threadId
                  )
                    return false;
                  const payload = PolicyApproval.readPayload(proposal);
                  if (!("routing" in payload)) return false;
                  return PolicyApproval.matchesSource(stored, {
                    command: payload.command,
                    principal: proposal.requestingPrincipal,
                    scope: proposal.scope,
                    ...(payload.sourceFingerprint === undefined
                      ? {}
                      : { sourceFingerprint: payload.sourceFingerprint }),
                  });
                },
                catch: () => new ThreadPolicyOperationError({ code: "command-conflict" }),
              });
              if (!sourceMatches)
                return yield* new ThreadPolicyOperationError({ code: "command-conflict" });
            }
            return { ...existing, committed: false as const, cancelledEffectIds: [] };
          }
          const reject = Effect.fnUntraced(function* (error: string) {
            const receipt: CommandReceiptStore.CommandReceiptV2 = {
              commandId: input.commandId,
              threadId: input.threadId,
              commandType: input.commandType,
              acceptedAt: input.acceptedAt,
              resultSequence: yield* eventStore.latestSequence({ threadId: input.threadId }),
              status: "rejected",
              error,
            };
            yield* commandReceipts.upsert(receipt);
            return {
              receipt,
              storedEvents: [],
              committed: false as const,
              cancelledEffectIds: [],
            };
          });

          // Joins commit under the joining thread's lock, so only this transaction excludes them.
          if (input.unlessGroupShared !== undefined) {
            const others = yield* sql`
              SELECT 1 FROM orchestration_v2_projection_threads
              WHERE deleted_at IS NULL AND thread_id <> ${input.threadId}
                AND CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.group.id') END = ${input.unlessGroupShared}
              LIMIT 1
            `;
            if (others.length > 0) return yield* reject("Another thread is in this group.");
          }

          const read = yield* checkThreadPolicyPins(input);
          const domainPlan = input.domainPlan;
          const commitNow = yield* DateTime.now;
          const resolvedAt = DateTime.formatIso(commitNow);
          let resolvingApproval: ThreadPolicyApprovalStore.StoredApproval | undefined;
          let approvedContinuation:
            | {
                readonly identity: ThreadPolicyContinuationStore.ContinuationApprovalIdentity;
                readonly capture: CapturedContinuationApproval;
                readonly outcome: "complete" | "continue";
                readonly followupRunId?: RunId;
              }
            | undefined;
          if (resolution !== undefined && approvals !== undefined) {
            const record = yield* approvals.get(
              resolution.request.proposalId,
              resolution.request.scope,
            );
            if (
              record === null ||
              record.digest !== resolution.request.digest ||
              record.sourceCommandId !== resolution.sourceCommandId
            )
              return yield* new ThreadPolicyOperationError({ code: "command-conflict" });
            if (record.status !== "pending") {
              if (domainPlan !== undefined || input.events.length > 0 || input.effects.length > 0)
                return yield* new ThreadPolicyRefusal({
                  threadId: input.threadId,
                  reason: "stale-decision",
                });
              const sequence =
                record.resultSequence ??
                (yield* eventStore.latestSequence({ threadId: input.threadId }));
              const receipt: CommandReceiptStore.CommandReceiptV2 = {
                commandId: input.commandId,
                threadId: input.threadId,
                commandType: input.commandType,
                acceptedAt: input.acceptedAt,
                resultSequence: sequence,
                status: "accepted",
                error: null,
              };
              yield* commandReceipts.upsert(receipt);
              yield* approvals.recordResponse(resolution.request, resolution.principal, {
                commandId: input.commandId,
                sequence,
                approval: ThreadPolicyApprovalStore.toPublicApproval(record),
              });
              return {
                receipt,
                storedEvents: [],
                outcomes: { runs: [] },
                committed: true as const,
                cancelledEffectIds: [],
              };
            }
            if ((resolution.status === "approved") !== (domainPlan !== undefined))
              return yield* new ThreadPolicyOperationError({ code: "invalid-input" });
            if (
              resolution.status !== "approved" &&
              (input.events.length > 0 ||
                input.effects.length > 0 ||
                resolution.continuation !== undefined)
            )
              return yield* new ThreadPolicyOperationError({ code: "invalid-input" });
            if (resolution.status === "stale") {
              const payload = yield* Effect.try({
                try: () => PolicyApproval.readPayload(record),
                catch: () => new ThreadPolicyOperationError({ code: "invalid-input" }),
              });
              if ("continuation" in payload) {
                if (continuations === undefined)
                  return yield* new ThreadPolicyOperationError({ code: "unavailable" });
                // A temporary provider-side blocker can arrive between preparation reads.
                // It must not turn a captured decision into a terminal stale result.
                if (
                  (yield* continuations.checkApproval(
                    PolicyApproval.continuationIdentity(record, payload.continuation),
                  )) === "blocked"
                )
                  return yield* new ThreadPolicyRefusal({
                    threadId: input.threadId,
                    reason: "busy",
                  });
              }
            }
            if (resolution.status === "approved") {
              if (resolution.request.decision !== "approve" || record.expiresAt <= resolvedAt)
                return yield* new ThreadPolicyRefusal({
                  threadId: input.threadId,
                  reason: "stale-decision",
                });
              const payload = yield* Effect.try({
                try: () => PolicyApproval.readPayload(record),
                catch: () => new ThreadPolicyOperationError({ code: "invalid-input" }),
              });
              if ("continuation" in payload) {
                const outcome = resolution.continuation;
                if (
                  continuations === undefined ||
                  outcome === undefined ||
                  outcome.outcome !== payload.continuation.decision.type
                )
                  return yield* new ThreadPolicyOperationError({ code: "invalid-input" });
                const identity = PolicyApproval.continuationIdentity(record, payload.continuation);
                const admission = yield* continuations.checkApproval(identity);
                if (admission !== "ready")
                  return yield* new ThreadPolicyRefusal({
                    threadId: input.threadId,
                    reason: admission === "blocked" ? "busy" : "stale-decision",
                  });
                approvedContinuation = { identity, capture: payload.continuation, ...outcome };
              } else if (resolution.continuation !== undefined) {
                return yield* new ThreadPolicyOperationError({ code: "invalid-input" });
              }
              const witness = yield* PolicyApproval.readWitness(input.threadId).pipe(
                Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore),
              );
              const captured = PolicyApproval.capturedPlan(payload);
              if (
                witness !== payload.witness ||
                domainPlan === undefined ||
                domainPlan.write.logicalTime !== captured.logicalTime ||
                DomainPlanner.canonicalJson(domainPlan.write.plan) !==
                  DomainPlanner.canonicalJson(captured.plan)
              )
                return yield* new ThreadPolicyRefusal({
                  threadId: input.threadId,
                  reason: "stale-decision",
                });
              approvedExpiresAt = record.expiresAt;
            }
            resolvingApproval = record;
          }
          let continuationLimit: { readonly maxContinuations: number } | undefined;
          const proposal = input.approvalProposal;
          if (proposal !== undefined) {
            if (
              approvals === undefined ||
              featureDomains === undefined ||
              domainPlan !== undefined ||
              resolution !== undefined ||
              input.events.length > 0 ||
              input.effects.length > 0 ||
              input.continuation !== undefined ||
              input.commandType !==
                (proposal.continuationClaim === undefined
                  ? "message.dispatch"
                  : "thread.policy.continue") ||
              input.commandId !== proposal.record.sourceCommandId ||
              input.threadId !== proposal.record.scope.threadId ||
              proposal.plan.write.commandId !== input.commandId ||
              DomainPlanner.canonicalJson(proposal.plan.write.scope) !==
                DomainPlanner.canonicalJson(proposal.record.scope) ||
              !proposal.plan.isCurrent()
            )
              return yield* new ThreadPolicyOperationError({ code: "invalid-input" });
            yield* commandReceipts.assertPolicyScope(proposal.record.scope);
            const payload = yield* Effect.try({
              try: () => PolicyApproval.readPayload(proposal.record),
              catch: () => new ThreadPolicyOperationError({ code: "invalid-input" }),
            });
            const witness = yield* PolicyApproval.readWitness(input.threadId).pipe(
              Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore),
            );
            const captured = PolicyApproval.capturedPlan(payload);
            if (
              witness !== payload.witness ||
              captured.logicalTime !== proposal.plan.write.logicalTime ||
              DomainPlanner.canonicalJson(captured.plan) !==
                DomainPlanner.canonicalJson(proposal.plan.write.plan) ||
              (yield* featureDomains.check(proposal.plan.write)) !== null
            )
              return yield* new ThreadPolicyRefusal({
                threadId: input.threadId,
                reason: "stale-decision",
              });
            const claim = proposal.continuationClaim;
            if ("continuation" in payload) {
              const owner = input.threadPolicyPins?.find(
                (entry) => entry.threadId === input.threadId,
              )?.pin;
              if (
                continuations === undefined ||
                claim === undefined ||
                owner?.supportsContinuationApprovals !== true ||
                owner.continuation === undefined ||
                claim.commandId !== input.commandId ||
                claim.observation.threadId !== input.threadId ||
                !bindingsEqual(claim.binding, payload.continuation.binding) ||
                !bindingsEqual(owner.binding, claim.binding) ||
                DomainPlanner.canonicalJson(claim.observation) !==
                  DomainPlanner.canonicalJson(payload.continuation.request.observation) ||
                owner.continuation.declaration.localId !== payload.continuation.handler.localId ||
                owner.continuation.declaration.contractVersion !==
                  payload.continuation.handler.contractVersion ||
                owner.continuation.declaration.domainId !== payload.continuation.handler.domainId ||
                (payload.continuation.decision.type === "continue" &&
                  claim.observation.lineage.depth >=
                    Math.min(
                      claim.observation.lineage.maxContinuations,
                      owner.continuation.declaration.maxContinuations,
                    ))
              )
                return yield* new ThreadPolicyOperationError({ code: "invalid-input" });
              if (
                payload.continuation.decision.type === "continue" &&
                owner.continuation.declaration.maxContinuations <
                  claim.observation.lineage.maxContinuations
              )
                continuationLimit = {
                  maxContinuations: owner.continuation.declaration.maxContinuations,
                };
              if (!(yield* continuations.isClaimCurrent(claim)))
                return yield* new ThreadPolicyRefusal({
                  threadId: input.threadId,
                  reason: "stale-decision",
                });
            } else if (claim !== undefined) {
              return yield* new ThreadPolicyOperationError({ code: "invalid-input" });
            }
            yield* withSql(
              RemovalGuards.refuseRemovedFiles(
                input.threadId,
                "command" in payload && payload.command.type === "message.dispatch"
                  ? payload.command.attachments.map(({ id }) => id)
                  : [],
              ),
            );
            yield* approvals.insert(proposal.record);
          }
          const continuation = input.continuation;
          const continuationSource =
            continuation === undefined
              ? approvedContinuation === undefined
                ? undefined
                : {
                    binding: approvedContinuation.capture.binding,
                    observation: approvedContinuation.capture.request.observation,
                    commandId: approvedContinuation.identity.commandId,
                    outcome: approvedContinuation.outcome,
                    followupRunId: approvedContinuation.followupRunId,
                  }
              : {
                  binding: continuation.claim.binding,
                  observation: continuation.claim.observation,
                  commandId: continuation.claim.commandId,
                  outcome: continuation.outcome,
                  followupRunId: continuation.followupRunId,
                };
          if (continuationSource !== undefined) {
            const owner = input.threadPolicyPins?.find(
              (entry) => entry.threadId === input.threadId,
            )?.pin;
            const handler = continuationSource.observation.lineage.handler;
            const lineage = continuationSource.observation.lineage;
            const invalidCreatedRun = input.events.some((event) => {
              if (event.type !== "run.created") return false;
              if (event.threadId === input.threadId)
                return (
                  continuationSource.outcome !== "continue" ||
                  event.payload.id !== continuationSource.followupRunId
                );
              const work = event.payload.policyWork;
              return (
                owner?.supportsRelatedWork !== true ||
                continuationSource.outcome === "refused" ||
                work === undefined ||
                work.parentThreadId !== input.threadId ||
                work.commandId !== continuationSource.commandId ||
                work.queuedOrdinal !== event.payload.ordinal ||
                event.payload.delegatedTaskId !== work.taskId ||
                work.owner.pluginId !== owner.binding.kind.pluginId ||
                work.owner.domainId !== handler.domainId ||
                work.owner.kindLocalId !== owner.binding.kind.localId ||
                work.owner.kindContractVersion !== owner.binding.kind.contractVersion ||
                work.owner.bindingRevision !== owner.binding.revision ||
                !domainPlan?.write.coreRevisions.some(
                  (revision) => revision.threadId === event.threadId,
                ) ||
                !domainPlan.write.plan.intents.some(
                  (intent) =>
                    intent.type === "related-work.enqueue" &&
                    intent.target.childThreadId === event.threadId &&
                    intent.target.parentRunId === work.parentRunId &&
                    intent.target.taskId === work.taskId &&
                    intent.target.key === work.owner.key &&
                    intent.key === work.key,
                )
              );
            });
            if (
              continuations === undefined ||
              owner?.continuation === undefined ||
              !bindingsEqual(owner.binding, continuationSource.binding) ||
              owner.continuation.declaration.localId !== handler.localId ||
              owner.continuation.declaration.contractVersion !== handler.contractVersion ||
              owner.continuation.declaration.domainId !== handler.domainId ||
              (continuationSource.outcome === "continue" &&
                lineage.depth >=
                  Math.min(
                    lineage.maxContinuations,
                    owner.continuation.declaration.maxContinuations,
                  )) ||
              (continuation !== undefined &&
                (continuationSource.commandId !== input.commandId ||
                  input.commandType !== "thread.policy.continue")) ||
              continuationSource.observation.threadId !== input.threadId ||
              (continuationSource.outcome !== "refused" && domainPlan === undefined) ||
              (continuationSource.outcome === "refused" &&
                (domainPlan !== undefined || continuation?.readSet === undefined)) ||
              invalidCreatedRun ||
              (continuationSource.outcome === "continue"
                ? continuationSource.followupRunId === undefined ||
                  !input.events.some(
                    (event) =>
                      event.type === "run.created" &&
                      event.threadId === input.threadId &&
                      event.payload.id === continuationSource.followupRunId,
                  )
                : continuationSource.followupRunId !== undefined)
            )
              return yield* new ThreadPolicyRefusal({
                threadId: input.threadId,
                reason: "invalid-decision",
              });
            if (
              continuation !== undefined &&
              (!continuation.isCurrent() ||
                !(yield* continuations.isClaimCurrent(continuation.claim)))
            )
              return yield* new ThreadPolicyRefusal({
                threadId: input.threadId,
                reason: "stale-decision",
              });
            if (
              continuationSource.outcome === "continue" &&
              owner.continuation.declaration.maxContinuations < lineage.maxContinuations
            )
              continuationLimit = {
                maxContinuations: owner.continuation.declaration.maxContinuations,
              };
            const readSet = continuation?.readSet;
            if (readSet !== undefined) {
              if (
                featureDomains === undefined ||
                readSet.scope.threadId !== input.threadId ||
                readSet.pluginId !== continuationSource.binding.kind.pluginId ||
                readSet.domainId !== continuationSource.observation.lineage.handler.domainId ||
                !readSet.coreRevisions.some((entry) => entry.threadId === input.threadId)
              )
                return yield* new ThreadPolicyRefusal({
                  threadId: input.threadId,
                  reason: "invalid-decision",
                });
              const snapshot = yield* featureDomains.inspect(readSet);
              const revisions = yield* featureDomains.coreRevisions(
                readSet.coreRevisions.map((entry) => entry.threadId),
              );
              if (
                (snapshot?.revision ?? 0) !== readSet.expectedRevision ||
                (snapshot !== null && snapshot.stateVersion !== readSet.stateVersion) ||
                revisions.some(
                  (entry) =>
                    !readSet.coreRevisions.some(
                      (expected) =>
                        expected.threadId === entry.threadId &&
                        expected.revision === entry.revision,
                    ),
                )
              )
                return yield* new ThreadPolicyRefusal({
                  threadId: input.threadId,
                  reason: "stale-decision",
                });
            }
          }
          if (domainPlan !== undefined) {
            if (featureDomains === undefined)
              return yield* new DomainStore.DomainError({
                operation: "commit",
                reason: "unavailable",
              });
            if (
              domainPlan.write.commandId !== (resolution?.sourceCommandId ?? input.commandId) ||
              domainPlan.write.scope.threadId !== input.threadId ||
              domainPlan.taskClaim !== undefined ||
              !domainPlan.write.coreRevisions.some((entry) => entry.threadId === input.threadId) ||
              domainPlan.events.some(
                (event) => !input.events.some((entry) => entry.id === event.id),
              ) ||
              domainPlan.effects.some(
                (effect) =>
                  !input.effects.some(
                    (entry) =>
                      entry.id === effect.id &&
                      DomainPlanner.canonicalJson(entry) === DomainPlanner.canonicalJson(effect),
                  ),
              )
            )
              return yield* new DomainStore.DomainError({
                operation: "commit",
                reason: "invalid-input",
              });
            if (!domainPlan.isCurrent())
              return yield* new DomainStore.DomainError({ operation: "commit", reason: "stale" });
            const createdThreadIds = new Set<ThreadId>();
            for (const event of input.events) {
              if (event.type !== "thread.created") continue;
              if (event.payload.id !== event.threadId || createdThreadIds.has(event.threadId))
                return yield* new DomainStore.DomainError({
                  operation: "commit",
                  reason: "invalid-input",
                });
              createdThreadIds.add(event.threadId);
              const existing = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${event.threadId} LIMIT 1
              `;
              if (existing.length > 0)
                return yield* new DomainStore.DomainError({
                  operation: "commit",
                  reason: "conflict",
                });
            }
            const previous = yield* featureDomains.check(domainPlan.write);
            if (previous !== null)
              return yield* new DomainStore.DomainError({
                operation: "commit",
                reason: "command-conflict",
              });
            const project = yield* projectStore.get(domainPlan.write.scope.projectId);
            if (Option.isNone(project))
              return yield* new DomainStore.DomainError({
                operation: "commit",
                reason: "invalid-scope",
              });
            for (const { threadId } of domainPlan.write.coreRevisions) {
              const thread = yield* projectionStore.findThread(threadId);
              const creation =
                threadId === input.threadId
                  ? input.events.find(
                      (event) => event.type === "thread.created" && event.threadId === threadId,
                    )
                  : undefined;
              const scopedThread =
                thread ?? (creation?.type === "thread.created" ? creation.payload : null);
              if (
                scopedThread === null ||
                scopedThread.deletedAt !== null ||
                scopedThread.projectId !== domainPlan.write.scope.projectId
              )
                return yield* new DomainStore.DomainError({
                  operation: "commit",
                  reason: "invalid-scope",
                });
            }
            for (const effect of domainPlan.effects) {
              const existing = yield* effectOutbox.get(effect.id);
              if (Option.isNone(existing)) continue;
              if (
                existing.value.request.type !== "plugin.task" ||
                effect.request.type !== "plugin.task"
              )
                return yield* new DomainStore.DomainError({
                  operation: "task-key",
                  reason: "command-conflict",
                });
              const { releaseId: _oldRelease, ...oldRequest } = existing.value.request;
              const { releaseId: _newRelease, ...newRequest } = effect.request;
              if (
                DomainPlanner.canonicalJson(oldRequest) !== DomainPlanner.canonicalJson(newRequest)
              )
                return yield* new DomainStore.DomainError({
                  operation: "task-key",
                  reason: "command-conflict",
                });
            }
          }
          // Domain task commits do not hold the orchestrator's thread lock. Recheck
          // owned work in this transaction before a binding change can commit.
          for (const event of input.events) {
            if (
              event.type === "thread.policy-summary-bound" &&
              event.payload.previousRevision > 0
            ) {
              if (continuations !== undefined) yield* continuations.reconcile;
              yield* projectionStore.assertThreadPolicyRebindAllowed(
                event.threadId,
                event.payload.previousRevision,
              );
            }
          }

          // Maintenance can purge a deleted source. Only a fork can reuse a run
          // still shown by another live fork. A merge-back needs a live source.
          if (input.commandType === "thread.fork" || input.commandType === "thread.merge_back") {
            for (const event of input.events) {
              let sourceId: ThreadId;
              let forkRunId: RunId | undefined;
              if (input.commandType === "thread.fork") {
                if (event.type !== "thread.created" || event.payload.forkedFrom?.type !== "run")
                  continue;
                sourceId = event.payload.forkedFrom.threadId;
                forkRunId = event.payload.forkedFrom.runId;
              } else {
                if (
                  event.type !== "context-transfer.created" ||
                  event.payload.type !== "merge_back"
                )
                  continue;
                sourceId = event.payload.sourceThreadId;
              }
              const source = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${sourceId} AND deleted_at IS NULL
              `;
              if (
                source.length === 0 &&
                (forkRunId === undefined ||
                  !(yield* projectionStore.isRunShownByLiveFork(sourceId, forkRunId)))
              ) {
                return yield* reject(
                  input.commandType === "thread.fork"
                    ? "Cannot fork a missing or deleted thread."
                    : "Cannot merge back from a missing or deleted thread.",
                );
              }
            }
          }

          // A request can finish planning before an ancestor Stop commits. Check
          // the source again with the new task, child, receipt and outbox still atomic.
          yield* assertDelegatedTaskAdmission(input);
          const settledChildren = input.settledChildren ?? [];
          const stoppedChildIds = settledChildren.flatMap((child) =>
            child.stopped ? [child.threadId] : [],
          );
          // Freeze cleanup authority before Stop changes the projections or closes
          // admission. This snapshot, the receipt and the Stop fence commit together.
          const stopCapture =
            (input.commandType === "thread.stop" || input.commandType === "run.interrupt") &&
            input.effects.some((effect) => effect.request.type === "delegated-tasks.stop")
              ? yield* captureDelegatedStopScope(
                  input.threadId,
                  new Set(settledChildren.map((child) => child.threadId)),
                  input.acceptedAt,
                )
              : undefined;
          const stopScope = stopCapture?.scope;
          const effects = input.effects.map((effect) =>
            stopScope !== undefined && effect.request.type === "delegated-tasks.stop"
              ? {
                  ...effect,
                  request: {
                    ...effect.request,
                    scope: stopScope,
                    ...(stopCapture?.modeLimit === undefined
                      ? {}
                      : {
                          modeLimit: {
                            runtimeMode: stopCapture.modeLimit.runtimeMode,
                            interactionMode: stopCapture.modeLimit.interactionMode,
                          },
                        }),
                  },
                }
              : effect,
          );
          const events: Array<OrchestrationV2DomainEvent> = keepsStoredGoal
            ? yield* Effect.forEach(input.events, keepStoredGoal)
            : [...input.events];
          if (stopCapture !== undefined)
            events.push(...(yield* delegatedStopMarkers(input, stopCapture.stopSources)));
          if (proposal !== undefined) {
            events.push(
              PolicyApproval.notice(
                ThreadPolicyApprovalStore.toPublicApproval(proposal.record),
                input.commandId,
                commitNow,
              ),
            );
            // Starting a run unsettles its thread, but a proposal starts none. Left settled, the
            // thread would wait for its answer in the collapsed part of the list.
            const thread = yield* projectionStore.getThread(input.threadId);
            if (thread.settledOverride === "settled")
              events.push({
                type: "thread.unsettled",
                id: EventId.make(`${input.commandId}:unsettle`),
                threadId: thread.id,
                providerInstanceId: thread.providerInstanceId,
                occurredAt: commitNow,
                payload: {
                  ...thread,
                  settledOverride: null,
                  settledAt: null,
                  unsettledAt: commitNow,
                  updatedAt: commitNow,
                },
              });
          }
          if (resolvingApproval !== undefined && resolution !== undefined)
            events.push(
              PolicyApproval.notice(
                {
                  ...ThreadPolicyApprovalStore.toPublicApproval(resolvingApproval),
                  status: resolution.status,
                  resolvedAt,
                },
                input.commandId,
                commitNow,
              ),
            );
          if (approvals !== undefined && input.approvalExpiryScope !== undefined) {
            if (
              input.commandType !== "thread.policy.approvals.expire" ||
              input.approvalExpiryScope.threadId !== input.threadId ||
              domainPlan !== undefined ||
              resolution !== undefined ||
              proposal !== undefined ||
              input.events.length > 0 ||
              input.effects.length > 0
            )
              return yield* new ThreadPolicyOperationError({ code: "invalid-input" });
            // The thread may have become a project since it asked; its approval still runs out.
            yield* commandReceipts.assertPolicyThread(input.approvalExpiryScope.threadId);
            for (const expired of yield* approvals.expire(input.approvalExpiryScope, resolvedAt))
              events.push(PolicyApproval.notice(expired, input.commandId, commitNow));
          }
          if (
            approvals !== undefined &&
            (input.commandType === "thread.stop" ||
              input.commandType === "thread.delete" ||
              stopScope !== undefined)
          ) {
            for (const threadId of [input.threadId, ...stoppedChildIds])
              for (const cancelled of yield* approvals.cancelThread(threadId, resolvedAt)) {
                if (input.commandType !== "thread.delete")
                  events.push(PolicyApproval.notice(cancelled, input.commandId, commitNow));
              }
          }
          // Settle with the command, including side chats and children, even if the provider
          // never acknowledges its interrupt. A later Retry can clear the Stop marker.
          const archived = new Set(
            events.flatMap((event) =>
              event.type === "thread.archived" || event.type === "thread.deleted"
                ? [event.threadId]
                : [],
            ),
          );
          for (const threadId of archived)
            events.push(...(yield* closeSteers(threadId, "archive")));
          for (const event of events) {
            if (
              event.type !== "turn-item.updated" ||
              event.payload.type !== "run_interrupt_request" ||
              event.payload.status !== "completed" ||
              event.payload.runId === null ||
              archived.has(event.threadId)
            )
              continue;
            events.push(...(yield* closeSteers(event.threadId, "stop", event.payload.runId)));
          }
          const completionOnlyRunIds = new Set(
            [
              input.updateDelegatedCompletionOnlyRunId,
              ...settledChildren.map((child) => child.closedRunId),
            ].flatMap((runId) => (runId === undefined ? [] : [runId])),
          );
          const normalized = yield* normalizeEvents(
            completionOnlyRunIds.size === 0 && input.runFieldUpdates === undefined
              ? events
              : yield* updateRunFieldOnly(events, (id) =>
                  completionOnlyRunIds.has(id)
                    ? "delegatedCompletion"
                    : input.runFieldUpdates?.get(id),
                ),
          );
          const storedEvents = [
            ...(yield* append({ commandId: input.commandId, events: normalized })),
          ];
          const featureCancelled =
            featureDomains !== undefined &&
            (input.commandType === "thread.stop" ||
              input.commandType === "thread.delete" ||
              stopScope !== undefined)
              ? (yield* Effect.forEach([input.threadId, ...stoppedChildIds], (threadId) =>
                  featureDomains.cancelThreadWork(threadId, {
                    deleted: input.commandType === "thread.delete",
                  }),
                )).flat()
              : [];
          // A Stop that changes nothing can still queue the stop of its delegated tasks.
          const sequence =
            storedEvents.at(-1)?.sequence ??
            (input.effects.length === 0 &&
            featureCancelled.length === 0 &&
            input.continuation === undefined &&
            input.approvalExpiryScope === undefined &&
            !(approvals !== undefined && input.commandType === "thread.stop") &&
            !(
              featureDomains !== undefined &&
              (input.commandType === "thread.stop" || input.commandType === "thread.delete")
            )
              ? undefined
              : yield* eventStore.latestSequence({ threadId: input.threadId }));
          if (sequence === undefined) {
            return yield* Effect.die(
              new Error(`Command ${input.commandId} produced no orchestration events.`),
            );
          }
          const outcomes = yield* applyStoredEvents(storedEvents, { read });
          // Cancellation follows capture so Stop's own terminal updates cannot schedule a wake.
          if (
            continuations !== undefined &&
            (input.commandType === "thread.stop" ||
              input.commandType === "thread.delete" ||
              stopScope !== undefined)
          )
            for (const threadId of [input.threadId, ...stoppedChildIds])
              yield* continuations.cancelThread(
                threadId,
                input.commandType === "thread.delete" ? "deleted" : "stopped",
              );
          if (continuations !== undefined)
            for (const event of input.events)
              if (
                event.type === "run.updated" &&
                retryReopensRun(input.commandType, event.payload.status)
              )
                yield* continuations.reopenRun(event.threadId, event.payload.ordinal);
          const domainCancelled =
            domainPlan === undefined || featureDomains === undefined
              ? []
              : yield* featureDomains.cancelOwnedWork(domainPlan.write);
          if (domainPlan !== undefined && featureDomains !== undefined)
            yield* featureDomains.persist(domainPlan.write, sequence);
          const coreCancelled = [
            ...(yield* Effect.forEach(archived, (threadId) =>
              effectOutbox.cancelUnsettled({
                threadId,
                effectTypes: ["provider-turn.steer"],
                reason: "Thread closed.",
              }),
            )).flat(),
            ...(yield* cancelUnsettledEffects(input.threadId, input.cancelUnsettledEffects)),
            ...(yield* Effect.forEach(settledChildren, (child) =>
              cancelUnsettledEffects(child.threadId, child.cancelUnsettledEffects),
            )).flat(),
          ];
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: sequence,
            status: "accepted",
            error: null,
          };
          if (canFoldOutbox(effects)) {
            yield* sql.batch([
              ...(yield* effectOutbox.prepareEnqueue(effects)),
              commandReceipts.prepareUpsert(receipt),
            ]);
          } else {
            yield* effectOutbox.enqueue(effects);
            yield* commandReceipts.upsert(receipt);
          }
          yield* AgentRequest.recordCommand(receipt, storedEvents);
          if (
            resolution !== undefined &&
            resolvingApproval !== undefined &&
            approvals !== undefined
          ) {
            const approval = yield* approvals.finalize({
              proposalId: resolution.request.proposalId,
              scope: resolution.request.scope,
              digest: resolution.request.digest,
              status: resolution.status,
              resolvedAt,
              resultSequence: sequence,
            });
            if (approval === null)
              return yield* new ThreadPolicyRefusal({
                threadId: input.threadId,
                reason: "stale-decision",
              });
            yield* approvals.recordResponse(resolution.request, resolution.principal, {
              commandId: input.commandId,
              sequence,
              approval,
            });
          }
          if (approvals !== undefined && input.commandType === "thread.delete")
            for (const event of input.events)
              if (event.type === "thread.deleted") yield* approvals.purgeThread(event.threadId);
          if (
            proposal?.continuationClaim !== undefined &&
            (continuations === undefined ||
              !(yield* continuations.transferApproval(proposal.continuationClaim, {
                ...continuationLimit,
                proposalId: proposal.record.id,
                resultSequence: sequence,
              })))
          )
            return yield* new ThreadPolicyRefusal({
              threadId: input.threadId,
              reason: "stale-decision",
            });
          if (
            approvedContinuation !== undefined &&
            (continuations === undefined ||
              !(yield* continuations.completeApproval(approvedContinuation.identity, {
                ...continuationLimit,
                outcome: approvedContinuation.outcome,
                commandId: approvedContinuation.identity.commandId,
                resultSequence: sequence,
                ...(approvedContinuation.followupRunId === undefined
                  ? {}
                  : { followupRunId: approvedContinuation.followupRunId }),
              })))
          )
            return yield* new ThreadPolicyRefusal({
              threadId: input.threadId,
              reason: "stale-decision",
            });
          if (
            continuation !== undefined &&
            continuations !== undefined &&
            !(yield* continuations.complete(continuation.claim, {
              ...continuationLimit,
              outcome: continuation.outcome,
              commandId: input.commandId,
              resultSequence: sequence,
              ...(continuation.followupRunId === undefined
                ? {}
                : { followupRunId: continuation.followupRunId }),
            }))
          )
            return yield* new ThreadPolicyRefusal({
              threadId: input.threadId,
              reason: "stale-decision",
            });
          if (input.policyRequest !== undefined) {
            const policyEvent = input.events.find(
              (event) => event.type === "thread.policy-summary-bound",
            );
            if (
              policyEvent?.type !== "thread.policy-summary-bound" ||
              policyEvent.threadId !== input.threadId
            )
              return yield* new ThreadPolicyOperationError({ code: "internal" });
            yield* commandReceipts.recordPolicyCommand(input.policyRequest, {
              status: "committed",
              commandId: input.commandId,
              binding: {
                ...policyEvent.payload.policy,
                config: policyEvent.payload.config === undefined ? {} : policyEvent.payload.config,
              },
              sequence,
            });
          }
          yield* checkThreadPolicyPins(input, true);
          if (domainPlan !== undefined && !domainPlan.isCurrent())
            return yield* new DomainStore.DomainError({ operation: "commit", reason: "stale" });
          if (proposal !== undefined && !proposal.plan.isCurrent())
            return yield* new ThreadPolicyRefusal({
              threadId: input.threadId,
              reason: "unavailable",
            });
          return {
            receipt,
            storedEvents,
            outcomes,
            committed: true as const,
            cancelledEffectIds: [...featureCancelled, ...domainCancelled, ...coreCancelled],
          };
        }),
        (result) =>
          Effect.gen(function* () {
            const stopThread = featureHooks?.stopThread;
            if (
              result.committed &&
              stopThread !== undefined &&
              (input.commandType === "thread.stop" ||
                input.commandType === "run.interrupt" ||
                input.commandType === "thread.delete")
            ) {
              yield* stopThread(input.threadId, input.commandType === "thread.delete");
              for (const child of input.settledChildren ?? [])
                if (child.stopped) yield* stopThread(child.threadId, false);
              for (const { event } of result.storedEvents) {
                if (event.type === "thread.deleted" && event.threadId !== input.threadId)
                  yield* stopThread(event.threadId, true);
              }
            }
            // Admit a committed user run before waking its worker. Replayed receipts never grant access.
            if (
              result.committed &&
              (input.commandType === "message.dispatch" || input.commandType === "thread.create")
            )
              yield* (
                featureHooks?.previewEvents?.(result.storedEvents, input.commandType) ?? Effect.void
              );
            yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
            if (result.committed && input.effects.length > 0) {
              yield* effectOutbox.notifyAvailable(
                EffectOutbox.lanesForEffects(input.effects),
                input.effects.length,
              );
            }
            if (result.committed) yield* publishStoredEvents(result.storedEvents, result.outcomes);
          }),
        "command",
        (result) =>
          !result.committed
            ? Effect.void
            : checkThreadPolicyGenerations(input).pipe(
                Effect.andThen(
                  Effect.suspend(
                    (): Effect.Effect<void, ThreadPolicyRefusal | DomainStore.DomainError> => {
                      const now = clock.currentTimeMillisUnsafe();
                      if (
                        input.approvalProposal !== undefined &&
                        !input.approvalProposal.plan.isCurrent()
                      )
                        return Effect.fail(
                          new ThreadPolicyRefusal({
                            threadId: input.threadId,
                            reason: "unavailable",
                          }),
                        );
                      const continuationClaim = input.approvalProposal?.continuationClaim;
                      if (
                        (continuationClaim !== undefined &&
                          now >= Date.parse(continuationClaim.expiresAt)) ||
                        (approvedExpiresAt !== undefined && now >= Date.parse(approvedExpiresAt)) ||
                        (input.continuation !== undefined &&
                          (!input.continuation.isCurrent() ||
                            now >= Date.parse(input.continuation.claim.expiresAt)))
                      )
                        return Effect.fail(
                          new ThreadPolicyRefusal({
                            threadId: input.threadId,
                            reason: "stale-decision",
                          }),
                        );
                      return input.domainPlan !== undefined && !input.domainPlan.isCurrent()
                        ? Effect.fail(
                            new DomainStore.DomainError({ operation: "commit", reason: "stale" }),
                          )
                        : Effect.void;
                    },
                  ),
                ),
              ),
      );
      return {
        receipt: result.receipt,
        storedEvents: result.storedEvents,
        committed: result.committed,
        cancelledEffectIds: result.cancelledEffectIds,
      };
    });

    const commitFeatureCommand = Effect.fn("EventSink.commitFeatureCommand")(function* (
      input: DomainPlanner.CompiledDomainPlan<PluginInvocationScope>,
    ) {
      if (featureDomains === undefined) {
        return yield* new DomainStore.DomainError({ operation: "commit", reason: "unavailable" });
      }
      const fence =
        input.taskClaim === undefined ? undefined : EffectOutbox.taskClaimFence(input.taskClaim);
      const result = yield* commitThenPublish(
        input.write.coreRevisions.map((entry) => entry.threadId),
        Effect.gen(function* () {
          if (
            !input.isCurrent() ||
            (fence !== undefined && !(yield* effectOutbox.isClaimCurrent(fence)))
          ) {
            return yield* new DomainStore.DomainError({ operation: "commit", reason: "stale" });
          }
          if (fence !== undefined && featureHooks?.admitFinalization !== undefined) {
            // A finalization can be revoked while the handler is running. Check its
            // original release under the same write lock as the result and receipt.
            const task = yield* effectOutbox.get(fence.effectId);
            if (Option.isNone(task) || task.value.request.type !== "plugin.task") {
              return yield* new DomainStore.DomainError({ operation: "commit", reason: "stale" });
            }
            const request = task.value.request;
            const admission = yield* featureHooks.admitFinalization({
              pluginId: request.pluginId,
              releaseId: request.releaseId,
              taskKey: request.task.key,
            });
            if (admission === "stale") {
              return yield* new DomainStore.DomainError({
                operation: "task-sources",
                reason: "stale",
              });
            }
          }
          const previous = yield* featureDomains.check(input.write);
          if (previous !== null) {
            if (fence !== undefined && !(yield* effectOutbox.succeedFenced(fence))) {
              return yield* new DomainStore.DomainError({ operation: "commit", reason: "stale" });
            }
            return {
              receipt: previous,
              replayed: true,
              events: [],
              outcomes: { runs: [] },
              cancelled: [],
            };
          }
          const { scope } = input.write;
          if (
            scope.type !== "environment" &&
            Option.isNone(yield* projectStore.get(scope.projectId))
          ) {
            return yield* new DomainStore.DomainError({
              operation: "commit",
              reason: "invalid-scope",
            });
          }
          const modeLimit = yield* DispatchModeLimit;
          const refuseAboveModeLimit = Effect.fnUntraced(function* (
            thread: OrchestrationV2AppThread,
          ) {
            if (modeLimit === undefined) return;
            const mode = exceededDispatchModeLimit(modeLimit, thread);
            if (mode === undefined) return;
            if (modeLimit.refused !== undefined) {
              yield* Ref.set(modeLimit.refused, {
                threadId: thread.id,
                mode,
                runtimeMode: thread.runtimeMode,
                interactionMode: thread.interactionMode,
              });
            }
            return yield* new DomainStore.DomainError({ operation: "commit", reason: "refused" });
          });
          for (const { threadId } of input.write.coreRevisions) {
            const thread = yield* projectionStore.findThread(threadId);
            if (
              thread === null ||
              thread.deletedAt !== null ||
              thread.projectId !== input.write.scope.projectId
            ) {
              return yield* new DomainStore.DomainError({
                operation: "commit",
                reason: "invalid-scope",
              });
            }
            if (threadId === input.write.scope.threadId) yield* refuseAboveModeLimit(thread);
          }
          for (const effect of input.effects) {
            if (effect.request.type === "plugin.wake") {
              // An archived or deleted thread is only skipped later, so the plugin's save still lands.
              const target = yield* projectionStore.findThread(effect.request.threadId);
              if (target === null || target.projectId !== scope.projectId)
                return yield* new DomainStore.DomainError({
                  operation: "commit",
                  reason: "invalid-scope",
                });
              yield* refuseAboveModeLimit(target);
              continue;
            }
            const existing = yield* effectOutbox.get(effect.id);
            if (Option.isNone(existing)) continue;
            if (
              existing.value.request.type !== "plugin.task" ||
              effect.request.type !== "plugin.task"
            ) {
              return yield* new DomainStore.DomainError({
                operation: "task-key",
                reason: "command-conflict",
              });
            }
            const { releaseId: _oldRelease, ...oldRequest } = existing.value.request;
            const { releaseId: _newRelease, ...newRequest } = effect.request;
            if (
              DomainPlanner.canonicalJson(oldRequest) !== DomainPlanner.canonicalJson(newRequest)
            ) {
              return yield* new DomainStore.DomainError({
                operation: "task-key",
                reason: "command-conflict",
              });
            }
          }
          const publishProjectWrites =
            input.projectWrites === undefined
              ? Effect.void
              : yield* input.projectWrites.pipe(
                  Effect.mapError(
                    (cause) =>
                      new DomainStore.DomainError({
                        operation: "project-writes",
                        reason:
                          cause.reason === "conflict"
                            ? "conflict"
                            : cause.reason === "stale"
                              ? "stale"
                              : cause.reason === "replay-conflict"
                                ? "command-conflict"
                                : cause.reason === "unavailable"
                                  ? "invalid-scope"
                                  : cause.reason === "incompatible" ||
                                      cause.reason === "migration-history"
                                    ? "incompatible"
                                    : "storage",
                        cause,
                      }),
                  ),
                );
          const normalized = yield* normalizeEvents(input.events);
          const events = yield* append({
            commandId: CommandId.make(input.write.commandId),
            events: normalized,
          });
          const outcomes = yield* applyStoredEvents(events);
          const coreSequence =
            events.at(-1)?.sequence ??
            (yield* eventStore.latestSequence(
              scope.threadId === undefined ? undefined : { threadId: scope.threadId },
            ));
          const cancelled = yield* featureDomains.cancelOwnedWork(
            input.write,
            input.taskClaim?.taskId,
          );
          const receipt = yield* featureDomains.persist(input.write, coreSequence);
          for (const intent of input.write.plan.intents) {
            if (intent.type.startsWith("related-work."))
              return yield* new DomainStore.DomainError({
                operation: "commit",
                reason: "unavailable",
              });
            if (intent.type !== "context-source.erase") continue;
            if (featureHooks?.eraseProjectSource === undefined || scope.type === "environment")
              return yield* new DomainStore.DomainError({
                operation: "erase-context",
                reason: "unavailable",
              });
            yield* featureHooks
              .eraseProjectSource(scope, input.write.pluginId, intent.sourceId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new DomainStore.DomainError({
                      operation: "erase-context",
                      reason: "storage",
                      cause,
                    }),
                ),
              );
          }
          if (fence !== undefined && !(yield* effectOutbox.succeedFenced(fence))) {
            return yield* new DomainStore.DomainError({ operation: "commit", reason: "stale" });
          }
          yield* effectOutbox.enqueue(input.effects);
          if (!input.isCurrent()) {
            return yield* new DomainStore.DomainError({ operation: "commit", reason: "stale" });
          }
          return { receipt, replayed: false, events, outcomes, cancelled, publishProjectWrites };
        }),
        (committed) =>
          Effect.gen(function* () {
            yield* effectOutbox.signalCancellations(committed.cancelled);
            if (fence !== undefined) yield* effectOutbox.notifySettled([fence.effectId]);
            if (!committed.replayed) {
              yield* committed.publishProjectWrites ?? Effect.void;
              if (input.effects.length > 0)
                yield* effectOutbox.notifyAvailable(
                  EffectOutbox.lanesForEffects(input.effects),
                  input.effects.length,
                );
              yield* publishStoredEvents(committed.events, committed.outcomes);
            }
          }),
        "background",
        (committed) =>
          Effect.suspend(() =>
            committed.replayed || input.isCurrent()
              ? Effect.void
              : Effect.fail(new DomainStore.DomainError({ operation: "commit", reason: "stale" })),
          ),
      ).pipe(
        Effect.mapError((cause) =>
          isDomainError(cause)
            ? cause
            : new DomainStore.DomainError({ operation: "commit", reason: "storage", cause }),
        ),
      );
      return { receipt: result.receipt, replayed: result.replayed };
    });

    const commitRejectedCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedCommand"]>[0]) {
      return yield* commitThenPublish(
        [input.threadId],
        Effect.gen(function* () {
          const sequence = yield* eventStore.latestSequence({ threadId: input.threadId });
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: sequence,
            status: "rejected",
            error: input.error,
          };
          yield* admitPolicyRequest(input);
          const inserted = yield* commandReceipts.insertIfAbsent(receipt);
          if (inserted) {
            if (input.policyRequest !== undefined)
              yield* commandReceipts.recordPolicyCommand(input.policyRequest, {
                status: "rejected",
                commandId: input.commandId,
                ...(input.policyRefusal === undefined ? {} : { refusal: input.policyRefusal }),
              });
            return receipt;
          }
          if (input.policyRequest !== undefined)
            yield* commandReceipts.recoverPolicyCommand(input.policyRequest);
          const existing = yield* commandReceipts.getByCommandId(input.commandId);
          return Option.getOrElse(existing, () => receipt);
        }),
        () => Effect.void,
      );
    });

    const usedByThreadCommand = (commandId: CommandId) =>
      Effect.fail(`Command ${commandId} was already used by a thread command.` as const);
    const existingProjectReceipt = (commandId: CommandId) =>
      commandReceipts.getProjectByCommandId(commandId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => usedByThreadCommand(commandId),
            onSome: Effect.succeed,
          }),
        ),
      );

    const commitProjectEvent = Effect.fnUntraced(function* (
      input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0],
    ) {
      const result = yield* commitThenPublish(
        [],
        Effect.gen(function* () {
          const reserved: CommandReceiptStore.ProjectCommandReceiptV2 = {
            commandId: input.commandId,
            projectId: input.projectId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          };
          if (!(yield* commandReceipts.insertIfAbsent(reserved))) {
            return { receipt: yield* existingProjectReceipt(input.commandId), event: undefined };
          }
          if (input.event.type === "project.deleted")
            yield* withSql(RemovalGuards.refuseWhileProjectHasThreads(input.projectId));
          const event = yield* eventStore.appendProjectEvent(input.event, ++allocated);
          yield* projectStore.apply(event);
          if (event.type === "project.deleted") {
            yield* effectOutbox.enqueue([purgePluginDataEffect(input.projectId)]);
          }
          const receipt = { ...reserved, resultSequence: event.sequence };
          yield* commandReceipts.upsert(receipt);
          return { receipt, event };
        }),
        (result) =>
          result.event === undefined
            ? Effect.void
            : (result.event.type === "project.deleted"
                ? effectOutbox.notifyAvailable(["maintenance", "housekeeping"])
                : Effect.void
              ).pipe(Effect.andThen(eventStore.publishCommitted([result.event]))),
        "command",
      );
      return { receipt: result.receipt, committed: result.event !== undefined };
    });

    // Project locks don't serialize one command id sent for two projects, so without this both
    // could run beforeCommit and the one that loses the receipt would still have written.
    const beforeCommitLane = yield* Semaphore.make(1);

    const commitProjectCommandEffect = Effect.fn("orchestrationV2.EventSink.commitProjectCommand")(
      function* (input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0]) {
        const { beforeCommit } = input;
        if (beforeCommit === undefined) return yield* commitProjectEvent(input);
        return yield* beforeCommitLane.withPermit(
          Effect.gen(function* () {
            const existing = yield* commandReceipts.getProjectByCommandId(input.commandId);
            if (Option.isSome(existing)) return { receipt: existing.value, committed: false };
            if (Option.isSome(yield* commandReceipts.getByCommandId(input.commandId))) {
              return yield* usedByThreadCommand(input.commandId);
            }
            yield* beforeCommit;
            return yield* commitProjectEvent(input);
          }),
        );
      },
    );

    const commitRejectedProjectCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedProjectCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedProjectCommand"]>[0]) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const receipt: CommandReceiptStore.ProjectCommandReceiptV2 = {
            commandId: input.commandId,
            projectId: input.projectId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: yield* eventStore.latestApplicationSequence,
            status: "rejected",
            error: input.error,
          };
          return (yield* commandReceipts.insertIfAbsent(receipt))
            ? receipt
            : yield* existingProjectReceipt(input.commandId);
        }),
      );
    });

    const catchUp = (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly threadId?: ThreadId;
      readonly eventType?: OrchestrationV2DomainEvent["type"];
    }): Stream.Stream<OrchestrationV2StoredEvent, unknown> => {
      const pageSize = 256;
      const loop = (afterSequence: number): Stream.Stream<OrchestrationV2StoredEvent, unknown> =>
        Stream.unwrap(
          eventStore
            .read({
              afterSequence,
              throughSequence: input.throughSequence,
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
              ...(input.eventType === undefined ? {} : { eventType: input.eventType }),
              limit: pageSize,
            })
            .pipe(
              Stream.runCollect,
              Effect.map((chunk) => Array.from(chunk)),
              Effect.map((events) => {
                if (events.length === 0) {
                  return Stream.empty;
                }
                const current = Stream.fromIterable(events);
                const last = events.at(-1)?.sequence ?? input.throughSequence;
                return events.length < pageSize || last >= input.throughSequence
                  ? current
                  : Stream.concat(current, loop(last));
              }),
            ),
        );
      return loop(input.afterSequence);
    };

    const stream = (input?: Parameters<EventSinkV2Shape["stream"]>[0]) => {
      const afterSequence = input?.afterSequence ?? 0;
      const reactor = input?.reactor;
      const matches = (stored: OrchestrationV2StoredEvent) =>
        (input?.threadId === undefined || stored.event.threadId === input.threadId) &&
        (input?.eventType === undefined || stored.event.type === input.eventType) &&
        (reactor === undefined || reactorEventStreamIncludes(reactor, stored));
      const replay = (throughSequence: number) => {
        if (afterSequence >= throughSequence) return Stream.empty;
        const memory =
          input?.threadId === undefined
            ? recent.all(afterSequence, throughSequence)?.filter((stored) => "event" in stored)
            : recent.thread(input.threadId, afterSequence, throughSequence);
        if (memory && afterSequence >= recent.startedAfter)
          return Stream.fromIterable(memory.filter(matches));
        if (input?.bounded && !input.eventType) return Stream.fail(new ReplayGap());
        return catchUp({
          afterSequence,
          throughSequence,
          ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
        }).pipe(Stream.filter(matches));
      };
      if (input?.throughSequence !== undefined) {
        const replayed = replay(input.throughSequence);
        return input.bounded === true
          ? replayed.pipe(Stream.map(projectStoredEventForWire))
          : replayed;
      }
      const subscribe = Effect.gen(function* () {
        if (input?.threadId !== undefined) {
          const channel = yield* RcMap.get(liveEventsByThread, input.threadId);
          return yield* PubSub.subscribe(channel);
        }
        if (input?.eventType === undefined) {
          return yield* PubSub.subscribe(
            reactor === undefined ? liveEvents : liveReactorEvents[reactor],
          );
        }
        let pubsub = liveEventsByType.get(input.eventType);
        if (pubsub === undefined) {
          const created = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
          pubsub = liveEventsByType.get(input.eventType) ?? created;
          liveEventsByType.set(input.eventType, pubsub);
        }
        return yield* PubSub.subscribe(pubsub);
      });
      if (input?.liveOnly) {
        const ready = input.liveOnly;
        return Stream.unwrap(
          Effect.gen(function* () {
            const subscription = yield* subscribe;
            yield* ready;
            return Stream.fromSubscription(subscription).pipe(Stream.filter(matches));
          }),
        );
      }
      if (input?.bounded === true) {
        const live = replayAndBufferProjectedLiveEvents({
          subscribe,
          latestSequence: eventStore.latestSequence(
            input.threadId ? { threadId: input.threadId } : undefined,
          ),
          afterSequence,
          filter: matches,
          replay,
          project: projectStoredEventForWire,
        });
        if (!input.threadId || input.eventType) return live;
        // The initial replay is sent before this stream is pulled. A rejection at
        // exactly the last replayed sequence is invisible to a normal range check.
        const id = input.threadId;
        const rejectedThrough = recent.rejectedThrough.get(id);
        return Stream.unwrap(
          RcMap.get(reload, id).pipe(
            Effect.map((signal) =>
              recent.rejectedThrough.get(id) !== rejectedThrough
                ? Stream.fail(new ReplayGap())
                : live.pipe(Stream.interruptWhen(Deferred.await(signal))),
            ),
          ),
        );
      }
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* subscribe;
          const highWater = yield* eventStore.latestSequence();
          const fresh = Stream.fromSubscription(subscription).pipe(
            Stream.filter((stored) => stored.sequence > Math.max(highWater, afterSequence)),
          );
          // Unscoped subscriptions read a channel that already holds exactly what they match.
          const live =
            input?.threadId === undefined && input?.eventType === undefined
              ? fresh
              : fresh.pipe(Stream.filter(matches));
          return Stream.concat(replay(highWater), live);
        }),
      );
    };

    const commitThenPublish = <A, E, R>(
      threadIds: ReadonlyArray<ThreadId>,
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
      _priority: "command" | "background" = "background",
      check?: (committed: A) => Effect.Effect<void, E>,
      completing?: RunId,
      beforeLane?: Effect.Effect<A | undefined, E, R>,
    ) =>
      Effect.flatMap(CurrentProviderBatch, (batch) => {
        if (!batch)
          return commitThenPublishNow(
            transaction,
            publish,
            threadIds,
            completing,
            check,
            beforeLane,
          );
        const before = allocated;
        const count = batch.publish.length;
        const checks = batch.checks.length;
        return Effect.flatMap(TurnItemPositionStore.Undo, (undo) => {
          const changes = undo?.length ?? 0;
          return sql
            .withTransaction(
              Effect.gen(function* () {
                const early = beforeLane === undefined ? undefined : yield* beforeLane;
                if (early !== undefined) return early;
                return yield* transaction;
              }).pipe(Effect.tap((value) => check?.(value) ?? Effect.void)),
            )
            .pipe(
              Effect.onError(() =>
                Effect.sync(() => {
                  allocated = before;
                  batch.publish.length = count;
                  batch.checks.length = checks;
                  for (const revert of undo?.splice(changes).reverse() ?? []) revert();
                }),
              ),
              Effect.tap((value) =>
                Effect.sync(() => {
                  if (check !== undefined) batch.checks.push(check(value));
                  batch.publish.push(publish(value));
                }),
              ),
            );
        });
      });

    const withProviderBatch: EventSinkV2Shape["withProviderBatch"] = Effect.fn(
      "orchestrationV2.EventSink.providerBatch",
    )(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      if ((yield* CurrentProviderBatch) !== undefined) return yield* effect;
      const batch: ProviderBatchPublication = {
        publish: [],
        checks: [],
        eventCount: 0,
      };
      let started = false;
      const result = yield* commitThenPublishNow(
        // BEGIN goes out with the first statement, so run one before the body can start.
        sql`SELECT 1`.pipe(
          Effect.andThen(
            Effect.sync(() => {
              started = true;
            }),
          ),
          Effect.andThen(effect.pipe(Effect.provideService(CurrentProviderBatch, batch))),
        ),
        () => Effect.forEach(batch.publish, (publish) => publish, { discard: true }),
        undefined,
        undefined,
        () =>
          Effect.forEach(batch.checks, (check) => check, { discard: true }).pipe(
            Effect.mapError(
              (cause) => new EventSinkWriteError({ eventCount: batch.eventCount, cause }),
            ),
          ),
      ).pipe(
        // Normalization mutates run-local state, so only retry before its transaction body starts.
        Effect.retry({
          while: (cause) =>
            !started && SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError",
          times: 2,
        }),
        Effect.mapError((cause) =>
          SqlError.isSqlError(cause) || isProjectionError(cause) || progressRejected(cause)
            ? new EventSinkWriteError({ eventCount: batch.eventCount, cause })
            : cause,
        ),
      );
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": batch.eventCount,
        "orchestration_v2.batch_writes": batch.publish.length,
      });
      return result;
    });

    // Start tracking a terminal report as soon as it enters ingestion. Recovery
    // waits outside the writer for any report that has not finished publishing.
    const reporting = new Map<Deferred.Deferred<void>, string>();
    const pendingTurnReports = (ids: ReadonlyArray<string>) =>
      Array.from(reporting)
        .filter(([, id]) => ids.includes(id))
        .map(([done]) => Deferred.await(done));
    const isReport = (event: {
      type: string;
    }): event is Extract<
      ProviderAdapterEvent,
      { type: "turn.terminal" | "provider_turn.updated" }
    > => event.type === "turn.terminal" || event.type === "provider_turn.updated";

    return EventSinkV2.of({
      updateSteer: (input) =>
        updateSteer(input).pipe(
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 1, cause })),
        ),
      settleSteersAfterProcessLoss: (input) =>
        settleSteersAfterProcessLoss(input).pipe(
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      commitFeatureCommand,
      drainProviderEvents: progress
        .flush()
        .pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      afterProviderCommit: (effect) => sql.afterCommit(effect),
      consumeProviderEvents: (source, process, after, runId) => {
        const consume = source.pipe(
          Stream.mapEffect((event) =>
            Effect.suspend(() => {
              const work = process(event).pipe(Effect.andThen(after));
              if (!isReport(event)) return work;
              const status =
                event.type === "turn.terminal" ? event.status : event.providerTurn.status;
              if (status !== "completed" && status !== "failed") return work;
              const done = Deferred.makeUnsafe<void>();
              reporting.set(
                done,
                event.type === "turn.terminal" ? event.providerTurnId : event.providerTurn.id,
              );
              return work.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    reporting.delete(done);
                    Deferred.doneUnsafe(done, Exit.void);
                  }),
                ),
              );
            }),
          ),
          Stream.takeUntil(Boolean),
          Stream.runDrain,
        );
        return runId === undefined
          ? consume
          : progress
              .watch(runId, consume)
              .pipe(
                Effect.mapError((cause) =>
                  progressRejected(cause)
                    ? new EventSinkWriteError({ eventCount: 1, cause })
                    : cause,
                ),
              );
      },
      flushProviderEvents: (ids) =>
        Effect.forEach(ids, (id) => progress.flush(id), { discard: true }).pipe(
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      withProviderBatch,
      write: (input) =>
        writeEffect({ ...input, effects: [] }, true).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeWithEffects: (input) =>
        writeEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfRunCurrent: (input) =>
        writeIfRunCurrentEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfProviderThreadOwner: (input) =>
        writeIfProviderThreadOwnerEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfProviderThreadUnchanged: (input) =>
        writeIfProviderThreadUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfTurnItemUnchanged: (input) =>
        writeIfTurnItemUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfSubagentUnchanged: (input) =>
        writeIfSubagentUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      commitCommand: (input) =>
        commitCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: input.events.length,
                cause,
              }),
          ),
        ),
      commitRejectedCommand: (input) =>
        commitRejectedCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: 0,
                cause,
              }),
          ),
        ),
      commitProjectCommand: (input) =>
        commitProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 1, cause }),
          ),
        ),
      commitRejectedProjectCommand: (input) =>
        commitRejectedProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 0, cause }),
          ),
        ),
      stream: (input) =>
        stream(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                ...(input?.afterSequence === undefined
                  ? {}
                  : { afterSequence: input.afterSequence }),
                cause,
              }),
          ),
        ),
      latestSequence: (input) =>
        eventStore.latestSequence(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                cause,
              }),
          ),
        ),
      readByCommandId: (input) =>
        eventStore.readByCommandId(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                cause,
              }),
          ),
        ),
    } satisfies EventSinkV2Shape);
  }),
).pipe(Layer.provide(IdAllocator.layer), Layer.provide(NodeCrypto.layer));

/** Share the worker's outbox instance: enqueue wakeups are in-memory. */
export const layerFromStores = layerBase;

export const layerFromStoresWithDomains = Layer.unwrap(
  Effect.gen(function* () {
    const domains = yield* DomainStore.DomainStore;
    const hooks = yield* Effect.serviceOption(FeatureCommitHooks);
    return layerBase.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(DomainStore.DomainStore, domains),
          Option.isSome(hooks) ? Layer.succeed(FeatureCommitHooks, hooks.value) : Layer.empty,
        ),
      ),
    );
  }),
);

export const layer: Layer.Layer<
  EventSinkV2,
  never,
  EventStore.EventStoreV2 | ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient
> = layerBase.pipe(
  Layer.provide(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      EffectOutbox.layer,
      ProjectStore.layer,
      TurnItemPositionStore.layer,
    ),
  ),
);
