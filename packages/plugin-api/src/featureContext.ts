import {
  MessageId,
  PluginOperationDeclaration,
  PluginOperationScope,
  ProviderThreadId,
  RunAttemptId,
  RunId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { FeatureDomainSnapshot } from "./featureDomain.ts";
import type { FeatureDomainReadError } from "./featureServer.ts";

export const FeatureContextPhase = Schema.Literals(["start", "steer"]);
export const FeatureContextDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  order: Schema.Int.check(Schema.isBetween({ minimum: -10_000, maximum: 10_000 })),
  policy: Schema.Literals(["optional", "required"]),
  maxTokens: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16_000 })),
  phases: Schema.NonEmptyArray(FeatureContextPhase).check(Schema.isMaxLength(2)),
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
    /**
     * This plugin's entries in the most recent 100 scoped delivery attempts.
     * The window is bounded before plugin filtering; absence does not prove non-delivery.
     * Acceptance records transport delivery, not current native-session context retention.
     */
    readonly readDeliveries: Effect.Effect<
      ReadonlyArray<FeatureContextReceipt>,
      FeatureDomainReadError
    >;
    readonly readDomainSnapshot: (
      domainId: string,
    ) => Effect.Effect<FeatureDomainSnapshot, FeatureDomainReadError>;
  }
>()("@t3tools/plugin-api/featureContext/FeatureContextInvocation") {}

export interface FeatureContextImplementation {
  readonly declaration: FeatureContextDeclaration;
  readonly collect: (
    request: FeatureContextRequest,
  ) => Effect.Effect<
    ReadonlyArray<FeatureContextItem>,
    unknown,
    FeatureContextInvocation | Scope.Scope
  >;
  /** A false result invalidates this contributor's entire selected snapshot. */
  readonly revalidate: (
    request: FeatureContextRequest,
    items: ReadonlyArray<FeatureContextItem>,
  ) => Effect.Effect<boolean, unknown, FeatureContextInvocation | Scope.Scope>;
}

const Implementation = Schema.Struct({
  declaration: FeatureContextDeclaration,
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
    [...actual.phases].sort().join() !== [...declaration.phases].sort().join()
  )
    throw new Error("A feature exported a different context declaration.");
  return implementation;
}
