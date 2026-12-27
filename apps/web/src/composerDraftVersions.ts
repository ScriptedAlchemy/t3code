import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";

const SendDelivery = Schema.Struct({
  threadId: ThreadId,
  commandId: CommandId,
  messageId: MessageId,
  /** The command that makes `threadId`, for a side chat. */
  forkCommandId: Schema.optionalKey(CommandId),
});
/** The thread a message goes to, and the ids that let the server recognize it again. */
export type SendDelivery = typeof SendDelivery.Type;

/** What makes a version a sent message that the server has not confirmed. */
export const SentMessage = Schema.Struct({
  /** Where it goes: a side chat of the draft's thread, that thread, or a thread it creates. */
  kind: Schema.Literals(["side-chat", "thread", "new-threads"]),
  /** The first one's message id also identifies the message. */
  deliveries: Schema.NonEmptyArray(SendDelivery),
  /** New with each Send, also of the same message. A pick or a new command id keeps it. */
  attempt: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  modelSelectionByProvider: Schema.Record(Schema.String, ModelSelection),
  activeProvider: Schema.NullOr(ProviderInstanceId),
});
export const isSentMessage = Schema.is(SentMessage);

export type DraftVersionStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

// Not from lib/utils, which imports the draft store.
export const newId = () => crypto.getRandomValues(new Uint32Array(4)).join("-");

export const VERSION_PREFIX = "t3code:composer-draft:v1:";
export const ERASED_PREFIX = "t3code:composer-draft-erased:";

export const isDraftVersionStorageKey = (key: string) =>
  key.startsWith(VERSION_PREFIX) || key.startsWith(ERASED_PREFIX);
