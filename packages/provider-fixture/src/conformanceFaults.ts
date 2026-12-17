import {
  MessageId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const LOST_START_ACK = "[fixture:lost-start-ack]";
export const DELIVERY_FAULT_JOURNAL = "federation-fixture-delivery.ndjson";

export const ConformanceDeliveryFault = Schema.Struct({
  stage: Schema.Literals(["attempted", "accepted"]),
  instanceId: ProviderInstanceId,
  sessionId: ProviderSessionId,
  threadId: ThreadId,
  runId: RunId,
  attemptId: RunAttemptId,
  providerThreadId: ProviderThreadId,
  providerTurnId: Schema.optionalKey(ProviderTurnId),
  messageId: MessageId,
  messageText: Schema.String,
  appContext: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      text: Schema.String,
      updatedAt: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type ConformanceDeliveryFault = typeof ConformanceDeliveryFault.Type;
