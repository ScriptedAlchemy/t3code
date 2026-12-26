import {
  MessageId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  PluginOperationDeclaration,
  type PluginOperationJson,
  PluginOperationScope,
} from "@t3tools/contracts/plugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { FeatureEvidence, FeatureProjectEvidence } from "./featureEvidence.ts";
import type { FeatureProjectStorage } from "./featureProjectStorage.ts";
import type { FeatureInvocation } from "./featureServer.ts";
import type { FeatureServiceInvocation, FeatureServices } from "./featureServices.ts";

/** Context journal reads fail closed; the host never reports partial delivery history. */
export class FeatureContextReadError extends Schema.TaggedError<
  FeatureContextReadError,
  { readonly brand: unique symbol }
>()("FeatureContextReadError", {
  reason: Schema.Literals(["unavailable", "incompatible", "internal"]),
}) {}

export const FeatureContextPhase = Schema.Literals(["start", "steer"]);
export const FeatureContextDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  order: Schema.Int.check(Schema.isBetween({ minimum: -10_000, maximum: 10_000 })),
  policy: Schema.Literals(["optional", "required"]),
  maxTokens: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16_000 })),
  phases: Schema.NonEmptyArray(FeatureContextPhase).check(Schema.isMaxLength(2)),
  sessionTransition: Schema.optionalKey(Schema.Literal("1")),
  /** Opts in to `summarizeHandoff`. */
  handoffSummary: Schema.optionalKey(Schema.Literal("1")),
});
export type FeatureContextDeclaration = typeof FeatureContextDeclaration.Type;

export const FeatureContextRequest = Schema.Struct({
  scope: PluginOperationScope,
  runId: RunId,
  attemptId: RunAttemptId,
  messageId: MessageId,
  providerThreadId: ProviderThreadId,
  nativeThreadId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  phase: FeatureContextPhase,
  text: Schema.String.check(Schema.isMaxLength(256_000)),
});
export type FeatureContextRequest = typeof FeatureContextRequest.Type;

export const FeatureContextCoverage = Schema.Struct({
  revision: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  fromRunOrdinal: Schema.Int.check(Schema.isGreaterThan(0)),
  throughRunOrdinal: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type FeatureContextCoverage = typeof FeatureContextCoverage.Type;

export const FeatureContextTransitionRequest = Schema.Struct({
  turn: FeatureContextRequest,
  coverage: FeatureContextCoverage,
  maxSummaryBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
});
export type FeatureContextTransitionRequest = typeof FeatureContextTransitionRequest.Type;

export const FeatureContextTransition = Schema.Union([
  Schema.Struct({ action: Schema.Literal("continue") }),
  Schema.Struct({
    action: Schema.Literal("restart"),
    coverage: FeatureContextCoverage,
    summary: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(65_536)),
  }),
]);
export type FeatureContextTransition = typeof FeatureContextTransition.Type;

/** One saved item that the provider's next conversation may not receive in full. */
export interface FeatureContextHandoffItem {
  readonly itemId: TurnItemId;
  /** Differs from the turn's thread for history inherited from a fork. */
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  /** Set for user and assistant messages. */
  readonly messageId: MessageId | null;
  readonly kind: string;
}

export interface FeatureContextHandoffRequest {
  /** Names no native thread: the provider may be new to this thread. */
  readonly turn: FeatureContextRequest;
  /** Oldest first within each thread. */
  readonly items: ReadonlyArray<FeatureContextHandoffItem>;
}

/** Text that stands in for the items it cites. The host names the plugin and the citations beside it. */
export const FeatureContextHandoffSummary = Schema.Struct({
  text: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(16_384)),
  itemIds: Schema.NonEmptyArray(TurnItemId),
});
export type FeatureContextHandoffSummary = typeof FeatureContextHandoffSummary.Type;
export const FeatureContextHandoffSummaries = Schema.Array(FeatureContextHandoffSummary).check(
  Schema.isMaxLength(64),
);

const SourceIdentifier = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048));
export const FeatureContextItem = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  sourceId: SourceIdentifier,
  sourceRevision: SourceIdentifier,
  text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(65_536)),
});
export type FeatureContextItem = typeof FeatureContextItem.Type;
export const FeatureContextReceipt = Schema.Struct({
  deliveryId: Schema.String,
  planDigest: Schema.String,
  phase: FeatureContextPhase,
  runId: RunId,
  attemptId: RunAttemptId,
  messageId: MessageId,
  providerThreadId: ProviderThreadId,
  nativeThreadId: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["accepted", "unsent", "uncertain", "dropped"]),
  releaseId: Schema.String,
  contributorId: Schema.String,
  contributorVersion: Schema.Int,
  sources: Schema.Array(
    Schema.Struct({
      localId: FeatureContextItem.fields.localId,
      sourceId: SourceIdentifier,
      sourceRevision: SourceIdentifier,
    }),
  ),
});
export type FeatureContextReceipt = typeof FeatureContextReceipt.Type;

export const FeatureContextNativeSession = Schema.Struct({
  id: Schema.String,
  continuityEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  nativeThreadId: Schema.optionalKey(Schema.String),
  retention: Schema.Literal("unknown"),
});
export type FeatureContextNativeSession = typeof FeatureContextNativeSession.Type;

export const FeatureContextDeliveryQuery = Schema.Struct({
  messageId: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(4_096)).pipe(Schema.decodeTo(MessageId)),
  ),
  source: Schema.optionalKey(
    Schema.Struct({
      sourceId: SourceIdentifier,
      sourceRevision: Schema.optionalKey(SourceIdentifier),
    }),
  ),
  nativeSession: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048)),
      continuityEpoch: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
  ),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});
export type FeatureContextDeliveryQuery = typeof FeatureContextDeliveryQuery.Type;

/**
 * Why the native session changed. "unknown" is a reason this build cannot name, stored by a newer
 * one: treat what was told before the boundary as no longer known to the agent.
 */
export const FeatureContextBoundaryReason = Schema.Literals([
  "identified",
  "replaced",
  "compacted",
  "closed",
  "rolled-back",
  "unknown",
]).pipe(Schema.catchDecoding(() => Effect.succeedSome("unknown" as const)));

export const FeatureContextDeliveryObservation = Schema.Struct({
  sequence: Schema.Int.check(Schema.isGreaterThan(0)),
  kind: Schema.Literals(["delivery", "native-boundary", "erasure"]),
  receipt: FeatureContextReceipt,
  nativeSession: FeatureContextNativeSession,
  contentErased: Schema.Boolean,
  nativeBoundary: Schema.optionalKey(
    Schema.Struct({
      session: FeatureContextNativeSession,
      reason: FeatureContextBoundaryReason,
    }),
  ),
});
export type FeatureContextDeliveryObservation = typeof FeatureContextDeliveryObservation.Type;

export const FeatureContextDeliveryPage = Schema.Struct({
  items: Schema.Array(FeatureContextDeliveryObservation).check(Schema.isMaxLength(100)),
  watermark: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  nextCursor: Schema.NullOr(FeatureContextDeliveryQuery.fields.cursor.schema),
  coverage: Schema.Literals(["complete", "unknown", "expired"]),
});
export type FeatureContextDeliveryPage = typeof FeatureContextDeliveryPage.Type;

export const FeatureContextObservationQuery = Schema.Struct({
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});
export type FeatureContextObservationQuery = typeof FeatureContextObservationQuery.Type;
export const FeatureContextObservationPage = Schema.Struct({
  items: Schema.Array(FeatureContextDeliveryObservation).check(Schema.isMaxLength(100)),
  cursor: FeatureContextObservationQuery.fields.cursor.schema,
  watermark: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  hasMore: Schema.Boolean,
  resync: Schema.optionalKey(Schema.Literals(["expired", "invalid-cursor"])),
});
export type FeatureContextObservationPage = typeof FeatureContextObservationPage.Type;
export const FeatureContextItems = Schema.Array(FeatureContextItem).check(
  Schema.isMaxLength(64),
  Schema.makeFilter(
    (items) => new TextEncoder().encode(JSON.stringify(items)).byteLength <= 65_536,
    { message: "Context contribution exceeds its encoded byte limit." },
  ),
);

/** Read capabilities are bound to the contributor and the host's persisted turn scope. */
export class FeatureContextInvocation extends Context.Service<
  FeatureContextInvocation,
  {
    readonly scope: PluginOperationScope;
    readonly readDomainSnapshot: FeatureInvocation["Service"]["readDomainSnapshot"];
    /** Queries a declared project worker resource in the checkout of this context invocation. */
    readonly queryProjectWorker?: (
      workerId: string,
      resourceId: string,
      input: typeof PluginOperationJson.Type,
    ) => Effect.Effect<typeof PluginOperationJson.Type, FeatureContextReadError>;
    /** Host identity for this persisted provider thread; retention is never inferred from delivery. */
    readonly readNativeSession: Effect.Effect<FeatureContextNativeSession, FeatureContextReadError>;
    /**
     * This plugin's most recent 100 delivery receipts. Use queryDeliveries for complete history.
     * Acceptance records transport delivery, not current native-session context retention.
     */
    readonly readDeliveries: Effect.Effect<
      ReadonlyArray<FeatureContextReceipt>,
      FeatureContextReadError
    >;
    /**
     * Filters apply before pagination. Follow nextCursor to exhaust the fixed watermark.
     * Complete covers the journal, not provider retention; uncertain sends yield unknown.
     * Expired requires a fresh query after source erasure or journal replacement.
     */
    readonly queryDeliveries: (
      query: FeatureContextDeliveryQuery,
    ) => Effect.Effect<FeatureContextDeliveryPage, FeatureContextReadError>;
    /** Durable metadata catch-up. On resync, rebuild from queryDeliveries before using the cursor. */
    readonly readDeliveryObservations: (
      query: FeatureContextObservationQuery,
    ) => Effect.Effect<FeatureContextObservationPage, FeatureContextReadError>;
  }
>()("@t3tools/plugin-api/featureContext/FeatureContextInvocation") {}

export type FeatureContextServices =
  | FeatureContextInvocation
  | FeatureEvidence
  | FeatureProjectEvidence
  | FeatureProjectStorage
  | FeatureServiceInvocation
  | FeatureServices
  | Scope.Scope;

export interface FeatureContextImplementation {
  /**
   * Proposes a fresh native session before a normal turn. The host supplies the entire eligible
   * history range and fences its canonical revision before persisting a durable handoff.
   * The host can refuse when history is incomplete, imported, inherited, or still has work running.
   */
  readonly transition?: (
    request: FeatureContextTransitionRequest,
  ) => Effect.Effect<FeatureContextTransition, unknown, FeatureContextServices>;
  /**
   * Offers summaries when a handoff to another provider, a recovery or an automatic restart cannot
   * carry all history. Each may cite only requested items, and no item twice. The host uses a
   * summary only when it brings in more items than it displaces, so cover several items with each. A
   * failure never stops the handoff: it goes ahead without them and says so.
   */
  readonly summarizeHandoff?: (
    request: FeatureContextHandoffRequest,
  ) => Effect.Effect<ReadonlyArray<FeatureContextHandoffSummary>, unknown, FeatureContextServices>;
  readonly declaration: FeatureContextDeclaration;
  readonly collect: (
    request: FeatureContextRequest,
  ) => Effect.Effect<ReadonlyArray<FeatureContextItem>, unknown, FeatureContextServices>;
  /** A false result invalidates this contributor's entire selected snapshot. */
  readonly revalidate: (
    request: FeatureContextRequest,
    items: ReadonlyArray<FeatureContextItem>,
  ) => Effect.Effect<boolean, unknown, FeatureContextServices>;
}

const Implementation = Schema.Struct({
  declaration: FeatureContextDeclaration,
  transition: Schema.optionalKey(
    Schema.declare((value): value is NonNullable<FeatureContextImplementation["transition"]> =>
      Predicate.isFunction(value),
    ),
  ),
  summarizeHandoff: Schema.optionalKey(
    Schema.declare(
      (value): value is NonNullable<FeatureContextImplementation["summarizeHandoff"]> =>
        Predicate.isFunction(value),
    ),
  ),
  collect: Schema.declare((value): value is FeatureContextImplementation["collect"] =>
    Predicate.isFunction(value),
  ),
  revalidate: Schema.declare((value): value is FeatureContextImplementation["revalidate"] =>
    Predicate.isFunction(value),
  ),
});
const decodeImplementation = Schema.decodeUnknownSync(Implementation);

export function validateFeatureContextImplementation(
  value: unknown,
  declaration: FeatureContextDeclaration,
): FeatureContextImplementation {
  const implementation = decodeImplementation(value);
  const actual = implementation.declaration;
  if (
    actual.localId !== declaration.localId ||
    actual.version !== declaration.version ||
    actual.order !== declaration.order ||
    actual.policy !== declaration.policy ||
    actual.maxTokens !== declaration.maxTokens ||
    actual.sessionTransition !== declaration.sessionTransition ||
    (implementation.transition !== undefined) !== (declaration.sessionTransition !== undefined) ||
    actual.handoffSummary !== declaration.handoffSummary ||
    (implementation.summarizeHandoff !== undefined) !==
      (declaration.handoffSummary !== undefined) ||
    [...actual.phases].sort().join() !== [...declaration.phases].sort().join()
  )
    throw new Error("A feature exported a different context declaration.");
  return implementation;
}
