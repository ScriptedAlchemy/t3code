import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, ThreadId } from "./baseSchemas.ts";

const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);

const ThreadKindLocalId = Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/));

export const ThreadKindIdentity = Schema.Struct({
  pluginId: Identifier,
  localId: ThreadKindLocalId,
  contractVersion: Identifier,
});
export type ThreadKindIdentity = typeof ThreadKindIdentity.Type;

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
export type ThreadKindDeclaration = typeof ThreadKindDeclaration.Type;

export const ThreadPolicyConfiguration = Schema.Json.check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 65_536,
    { message: "Thread policy configuration exceeds the size limit." },
  ),
);

export const ThreadPolicySelection = Schema.Struct({
  kind: ThreadKindIdentity,
  configVersion: PositiveInt,
  config: ThreadPolicyConfiguration,
});
export type ThreadPolicySelection = typeof ThreadPolicySelection.Type;

/** `null` selects built-in chat; `"distribution"` opts into the selection manifest's default. */
export const ThreadPolicyDefaultSelection = Schema.Union([
  ThreadPolicySelection,
  Schema.Literal("distribution"),
  Schema.Null,
]);
export type ThreadPolicyDefaultSelection = typeof ThreadPolicyDefaultSelection.Type;

export const ThreadPolicyBinding = Schema.Struct({
  ...ThreadPolicySelection.fields,
  revision: PositiveInt,
});
export type ThreadPolicyBinding = typeof ThreadPolicyBinding.Type;

/**
 * What a thread carries: its configuration stays in the policy history so full thread payloads
 * and events never ship a plugin's configuration.
 */
export const ThreadPolicySummary = Schema.Struct({
  kind: ThreadKindIdentity,
  configVersion: PositiveInt,
  revision: PositiveInt,
});
export type ThreadPolicySummary = typeof ThreadPolicySummary.Type;

export const BUILTIN_CHAT_POLICY_BINDING: ThreadPolicyBinding = Object.freeze({
  kind: Object.freeze({ pluginId: "t3.chat", localId: "chat", contractVersion: "1" }),
  configVersion: 1,
  config: Object.freeze({}),
  revision: 1,
});

export const isBuiltinChatPolicy = (policy: { readonly kind: ThreadKindIdentity }): boolean =>
  policy.kind.pluginId === BUILTIN_CHAT_POLICY_BINDING.kind.pluginId;

export const threadPolicySummaryOf = (policy: {
  readonly kind: ThreadKindIdentity;
  readonly configVersion: number;
  readonly revision: number;
}): ThreadPolicySummary => ({
  kind: policy.kind,
  configVersion: policy.configVersion,
  revision: policy.revision,
});

/** Threads written before policies existed use built-in chat. */
export const threadPolicyOf = (thread: {
  readonly policy?: ThreadPolicySummary | undefined;
}): ThreadPolicySummary => thread.policy ?? threadPolicySummaryOf(BUILTIN_CHAT_POLICY_BINDING);

/** A thread's revision changes with every selection, so it identifies the whole binding. */
export const sameThreadPolicy = (
  left: { readonly kind: ThreadKindIdentity; readonly revision: number },
  right: { readonly kind: ThreadKindIdentity; readonly revision: number },
): boolean =>
  left.revision === right.revision &&
  left.kind.pluginId === right.kind.pluginId &&
  left.kind.localId === right.kind.localId &&
  left.kind.contractVersion === right.kind.contractVersion;

export const ThreadPolicyHistoryEntry = Schema.Struct({
  binding: ThreadPolicyBinding,
  selectedAt: IsoDateTime,
});
export type ThreadPolicyHistoryEntry = typeof ThreadPolicyHistoryEntry.Type;

export const THREAD_POLICY_HISTORY_MAX_BYTES = 262_144;

export const ThreadPolicyHistoryPage = Schema.Struct({
  entries: Schema.Array(ThreadPolicyHistoryEntry).check(Schema.isMaxLength(100)),
  nextBeforeRevision: Schema.NullOr(PositiveInt),
}).check(
  Schema.makeFilter(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= THREAD_POLICY_HISTORY_MAX_BYTES,
    { message: "Thread policy history exceeds the page size limit." },
  ),
);
export type ThreadPolicyHistoryPage = typeof ThreadPolicyHistoryPage.Type;

export const ThreadPolicyHistoryInput = Schema.Struct({
  threadId: ThreadId,
  beforeRevision: Schema.optional(PositiveInt),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type ThreadPolicyHistoryInput = typeof ThreadPolicyHistoryInput.Type;

export const ThreadPolicyAvailability = Schema.Union([
  Schema.Struct({ available: Schema.Literal(true) }),
  Schema.Struct({
    available: Schema.Literal(false),
    reason: Schema.Literals(["unavailable", "incompatible", "invalid-config"]),
  }),
]);

export const ThreadPolicyState = Schema.Struct({
  binding: ThreadPolicyBinding,
  availability: ThreadPolicyAvailability,
  history: ThreadPolicyHistoryPage,
});
export type ThreadPolicyState = typeof ThreadPolicyState.Type;

export class ThreadPolicyRefusal extends Schema.TaggedError<ThreadPolicyRefusal>()(
  "ThreadPolicyRefusal",
  {
    threadId: ThreadId,
    reason: Schema.Literals([
      "unavailable",
      "incompatible",
      "invalid-config",
      "stale-binding",
      "busy",
    ]),
    expectedRevision: Schema.optional(PositiveInt),
    actualRevision: Schema.optional(PositiveInt),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "The selected thread policy is unavailable. Restore its plugin before sending another message. Thread history and Stop remain available.";
      case "incompatible":
        return "The selected thread policy requires a compatible plugin version. Thread history and Stop remain available.";
      case "invalid-config":
        return "The selected thread policy configuration is invalid.";
      case "stale-binding":
        return "The thread policy changed before this command committed. Refresh the thread and retry with its current selection.";
      case "busy":
        return "The thread policy cannot change while this thread has unfinished work.";
    }
  }
}
