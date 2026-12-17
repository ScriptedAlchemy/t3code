import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, ThreadId } from "./baseSchemas.ts";

const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);

export const ThreadKindIdentity = Schema.Struct({
  pluginId: Identifier,
  localId: Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/)),
  contractVersion: Identifier,
});
export type ThreadKindIdentity = typeof ThreadKindIdentity.Type;

const BuiltinChatPolicy = Schema.Struct({
  type: Schema.Literal("builtin"),
  localId: Schema.Literal("chat"),
  contractVersion: Schema.Literal("1"),
});

export const ThreadKindDeclaration = Schema.Struct({
  localId: ThreadKindIdentity.fields.localId,
  contractVersion: ThreadKindIdentity.fields.contractVersion,
  configVersion: PositiveInt,
  routing: BuiltinChatPolicy,
  continuation: BuiltinChatPolicy,
});
export type ThreadKindDeclaration = typeof ThreadKindDeclaration.Type;

const ThreadPolicyConfiguration = Schema.Json.check(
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

export const ThreadPolicyBinding = Schema.Struct({
  ...ThreadPolicySelection.fields,
  revision: PositiveInt,
});
export type ThreadPolicyBinding = typeof ThreadPolicyBinding.Type;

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

export const threadPolicyBindingOf = (thread: {
  readonly policyBinding?: ThreadPolicyBinding | undefined;
}): ThreadPolicyBinding => thread.policyBinding ?? BUILTIN_CHAT_POLICY_BINDING;

export const threadPolicySummaryOf = (thread: {
  readonly policyBinding?: ThreadPolicyBinding | undefined;
}): ThreadPolicySummary => {
  const { kind, configVersion, revision } = threadPolicyBindingOf(thread);
  return { kind, configVersion, revision };
};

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
        return "The selected thread policy is unavailable.";
      case "incompatible":
        return "The selected thread policy is incompatible.";
      case "invalid-config":
        return "The selected thread policy configuration is invalid.";
      case "stale-binding":
        return "The selected thread policy changed before the command committed.";
      case "busy":
        return "The thread policy cannot change while the thread has unfinished work.";
    }
  }
}
