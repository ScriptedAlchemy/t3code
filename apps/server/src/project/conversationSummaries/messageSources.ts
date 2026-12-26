import type {
  KnowledgeMessageRef,
  KnowledgeSourceUnavailableReason,
  MessageId,
  OrchestrationV2MessageProvenance,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { canReplayPrompt } from "@t3tools/provider-core/server/conversationEvidence";
import {
  messageEvidenceDigestInput,
  messageProvenance,
} from "@t3tools/provider-core/server/messageProvenance";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { PlatformError } from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";

type MessageSource =
  | {
      readonly state: "available";
      readonly source: KnowledgeMessageRef;
      readonly text: string;
      readonly title: string;
      readonly role: "user" | "assistant";
      readonly provenance?: OrchestrationV2MessageProvenance;
      readonly createdAt: string;
      readonly archived: boolean;
    }
  | { readonly state: "unavailable"; readonly reason: KnowledgeSourceUnavailableReason };

const sourceUnavailableReason = (
  projectId: ProjectId,
  thread: {
    readonly projectId: string;
    readonly deletedAt: unknown;
    readonly archivedAt: unknown;
  } | null,
  message: { readonly role: string; readonly streaming: boolean } | undefined,
): KnowledgeSourceUnavailableReason | null => {
  if (thread === null) return "missing";
  if (thread.projectId !== projectId) return "wrong_project";
  if (thread.deletedAt !== null) return "deleted";
  if (thread.archivedAt !== null) return "archived";
  if (!message || (message.role !== "user" && message.role !== "assistant")) return "missing";
  if (message.streaming) return "streaming";
  return null;
};

/** Reads several messages of one thread in one projection read, in input order. */
export const makeReadMessageSources = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Digest.Digest;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const digest = (text: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));
  return Effect.fn("ConversationSummaries.readMessageSources")(function* (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly sources: ReadonlyArray<{ readonly messageId: MessageId }>;
  }) {
    const project = yield* projects.get(input.projectId);
    if (Option.isNone(project) || project.value.deletedAt !== null)
      return input.sources.map(() => ({
        state: "unavailable" as const,
        reason: "deleted" as const,
      }));
    if (input.sources.length === 0) return [];
    const projection = yield* projections
      .getThreadRecords(input.threadId, ["messages"], {
        messageIds: input.sources.map((source) => source.messageId),
      })
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    const rolledBack = yield* sql<{ messageId: string }>`
      SELECT message.message_id AS "messageId"
      FROM orchestration_v2_projection_messages AS message
      JOIN orchestration_v2_projection_runs AS run ON run.run_id = message.run_id
      WHERE message.thread_id = ${input.threadId} AND run.status = 'rolled_back'
        AND ${sql.in(
          "message.message_id",
          input.sources.map((source) => source.messageId),
        )}
    `;
    const excluded = new Set(rolledBack.map((row) => row.messageId));
    const messages = new Map(
      projection?.messages
        .filter((message) => canReplayPrompt(message) && !excluded.has(message.id))
        .map((message) => [message.id, message]),
    );
    return yield* Effect.forEach(
      input.sources,
      // Per source inside the batch, which already has its span.
      Effect.fnUntraced(function* (source): Effect.fn.Return<MessageSource, PlatformError> {
        const message = messages.get(source.messageId);
        const reason = sourceUnavailableReason(
          input.projectId,
          projection?.thread ?? null,
          message,
        );
        if (reason !== null) return { state: "unavailable", reason };
        if (!projection || !message || (message.role !== "user" && message.role !== "assistant"))
          return { state: "unavailable", reason: "missing" };
        const provenance = message.role === "user" ? messageProvenance(message) : undefined;
        const contentDigest = yield* digest(messageEvidenceDigestInput(message.text, provenance));
        return {
          state: "available",
          source: {
            kind: "message",
            threadId: input.threadId,
            messageId: source.messageId,
            digest: contentDigest,
            ...(message.runId === null ? {} : { runId: message.runId }),
          },
          text: message.text,
          title: projection.thread.title,
          role: message.role,
          ...(provenance === undefined ? {} : { provenance }),
          createdAt: DateTime.formatIso(message.createdAt),
          archived: projection.thread.archivedAt !== null,
        };
      }),
    );
  });
});
