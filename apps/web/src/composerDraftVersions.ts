import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";

import { history, type DraftVersionStorage } from "@t3tools/plugin-saved-drafts";
import { getUiComposition } from "./federation/uiComposition";

export {
  newId,
  isDraftVersionStorageKey,
  type DraftVersionStorage,
} from "@t3tools/plugin-saved-drafts";

// Hydration precedes remote activation. The pinned plugin shares the remote's storage format.
export const draftHistory = () => getUiComposition().getSnapshot().draftHistory ?? history;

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
export const readDraftVersions = (storage: DraftVersionStorage) =>
  draftHistory().readDraftVersions(storage, isSentMessage);
