import {
  MessageId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const FIXTURE_PROVIDER_EVIDENCE_PREFIX = "T3_FIXTURE_EVIDENCE:";

export const FixtureProviderEvidence = Schema.fromJsonString(
  Schema.Struct({
    phase: Schema.Literals(["start", "steer"]),
    instanceId: ProviderInstanceId,
    sessionId: ProviderSessionId,
    threadId: ThreadId,
    runId: RunId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    messageText: Schema.String,
    appContext: Schema.Array(
      Schema.Struct({
        key: Schema.String,
        text: Schema.String,
        updatedAt: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
