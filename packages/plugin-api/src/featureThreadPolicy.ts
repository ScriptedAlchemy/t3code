import {
  CommandId,
  IsoDateTime,
  MessageId,
  NodeId,
  OrchestrationV2RunStatus,
  RunId,
  ThreadId,
  ThreadKindDeclaration,
  ThreadPolicyBinding,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { FeatureDomainPlan, FeatureDomainSnapshot } from "./featureDomain.ts";

export const FeatureThreadKindDeclaration = ThreadKindDeclaration;
export type FeatureThreadKindDeclaration = typeof FeatureThreadKindDeclaration.Type;

export const FeatureThreadRoutingRequest = Schema.Struct({
  phase: Schema.Literal("after-message-plan"),
  command: Schema.Struct({
    commandId: CommandId,
    messageId: MessageId,
    text: Schema.String.check(Schema.isMaxLength(256_000)),
  }),
  parent: Schema.Struct({
    threadId: ThreadId,
    runId: RunId,
    nodeId: Schema.NullOr(NodeId),
    status: OrchestrationV2RunStatus,
  }),
  snapshot: FeatureDomainSnapshot,
  revisions: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ).check(Schema.isMaxLength(32)),
  logicalTime: IsoDateTime,
  allocatedIds: Schema.Array(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  ).check(Schema.isMaxLength(96)),
});
export type FeatureThreadRoutingRequest = typeof FeatureThreadRoutingRequest.Type;

/** The host's ordinary message plan already exists; this hook adds atomic domain work. */
export const FeatureThreadRoutingInput = Schema.Struct({
  ...FeatureThreadRoutingRequest.fields,
  binding: ThreadPolicyBinding,
}).check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 1_048_576,
    { message: "Thread routing input exceeds the size limit." },
  ),
);
export type FeatureThreadRoutingInput = typeof FeatureThreadRoutingInput.Type;

export const FeatureThreadRoutingDecision = Schema.Union([
  Schema.Struct({ type: Schema.Literal("augment"), plan: FeatureDomainPlan }),
  Schema.Struct({
    type: Schema.Literal("refused"),
    reason: Schema.Literals(["unsupported", "invalid-request"]),
  }),
]);
export type FeatureThreadRoutingDecision = typeof FeatureThreadRoutingDecision.Type;

export interface FeatureThreadKindImplementation {
  readonly declaration: FeatureThreadKindDeclaration;
  readonly config: Schema.Codec<unknown, unknown>;
  /** Runs before commit on frozen snapshots. I/O and recursive dispatch are not supported. */
  readonly routing?: (input: FeatureThreadRoutingInput) => FeatureThreadRoutingDecision;
}

const Implementation = Schema.Struct({
  declaration: FeatureThreadKindDeclaration,
  config: Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
    Schema.isSchema(value),
  ),
  routing: Schema.optionalKey(
    Schema.declare((value): value is NonNullable<FeatureThreadKindImplementation["routing"]> =>
      Predicate.isFunction(value),
    ),
  ),
});
const decodeImplementation = Schema.decodeUnknownSync(Implementation, {
  onExcessProperty: "error",
});
const sameDeclaration = Schema.toEquivalence(FeatureThreadKindDeclaration);

export function validateFeatureThreadKindImplementation(
  value: unknown,
  declaration: FeatureThreadKindDeclaration,
): FeatureThreadKindImplementation {
  const implementation = decodeImplementation(value);
  if (!sameDeclaration(implementation.declaration, declaration))
    throw new Error("A feature exported a different thread kind declaration.");
  if ((declaration.routing.type === "plugin") !== (implementation.routing !== undefined))
    throw new Error("A feature must implement exactly its declared routing hook.");
  return implementation;
}
