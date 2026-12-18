import * as Schema from "effect/Schema";

import { PositiveInt } from "./baseSchemas.ts";

const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);

const ThreadKindLocalId = Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/));

const BuiltinChatPolicy = Schema.Struct({
  type: Schema.Literal("builtin"),
  localId: Schema.Literal("chat"),
  contractVersion: Schema.Literal("1"),
});

const PluginRoutingPolicy = Schema.Struct({
  type: Schema.Literal("plugin"),
  localId: ThreadKindLocalId,
  contractVersion: Schema.Literal("1"),
  domainId: Identifier.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/)),
});

const THREAD_POLICY_MAX_CONTINUATIONS = 32;

const ContinuationLimit = PositiveInt.check(
  Schema.isLessThanOrEqualTo(THREAD_POLICY_MAX_CONTINUATIONS),
);
const PluginContinuationPolicy = Schema.Struct({
  ...PluginRoutingPolicy.fields,
  maxContinuations: ContinuationLimit,
});

export const ThreadKindDeclaration = Schema.Struct({
  localId: ThreadKindLocalId,
  contractVersion: Identifier,
  configVersion: PositiveInt,
  routing: Schema.Union([BuiltinChatPolicy, PluginRoutingPolicy]),
  continuation: Schema.Union([BuiltinChatPolicy, PluginContinuationPolicy]),
});
