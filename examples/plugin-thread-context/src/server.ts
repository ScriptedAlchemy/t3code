import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import {
  type FeatureEvidenceRecord,
  FeatureProjectEvidence,
} from "@t3tools/plugin-api/feature-evidence";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { threadContextIdentity } from "./identity.ts";
import { createThreadContextFeature } from "./serverFeature.ts";
import { threadContextState } from "./state.ts";

export const { featurePlugin, runtimeIdentity } = createThreadContextFeature(
  threadContextIdentity,
  threadContextState,
);

const decodeMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

export const readProjectEvidence = Effect.fn("ThreadContextFixture.readProjectEvidence")(function* (
  threadId: ThreadId,
  cursor?: string,
) {
  const project = yield* FeatureProjectEvidence;
  if (cursor !== undefined) yield* project.awaitChange(cursor);
  const changes = yield* project.readChanges(
    cursor === undefined ? { limit: 10 } : { cursor, limit: 10 },
  );
  const thread = yield* project.thread(threadId);
  const page = yield* thread.query({ kind: "message", limit: 1 });
  const first = page.items[0];
  if (!first) return yield* Effect.die("The proof thread is missing its message.");
  const query = { kind: "message", id: first.id, revision: page.revision } as const;
  const chunks: Array<string> = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const chunk: FeatureEvidenceRecord = yield* thread.readRecord({ ...query, offset, limit: 128 });
    chunks.push(chunk.json);
    offset = chunk.nextOffset;
  }
  const message = yield* decodeMessage(chunks.join(""));
  return { changes, text: message.text, chunks: chunks.length };
});
