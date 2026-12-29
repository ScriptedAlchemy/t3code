import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { LinkedWorkReadEvidence, ThreadReadEvidence } from "@t3tools/plugin-api/feature-evidence";
import { conversationEvidenceText } from "@t3tools/provider-core/server/conversationEvidence";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  contributions,
  currentContributors,
  type EvidenceRuntime,
} from "../plugins/NativeEvidence.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

const encodeText = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const caller = (scope: McpInvocationScope) => {
  const sessionId = scope.thread?.providerSessionId ?? scope.client?.sessionId;
  return sessionId && !scope.client?.linked && scope.capabilities.has("orchestration")
    ? { sessionId, scopes: [AuthOrchestrationReadScope] }
    : undefined;
};

export const pageSummaries = Effect.fn("ThreadRead.summaries")(function* (
  runtime: EvidenceRuntime | undefined,
  scope: McpInvocationScope,
  projectId: ProjectId,
  threadId: ThreadId,
  items: OrchestratorMcpThreadReadResult["items"],
  crypto: Digest.Digest["Service"],
  sql: SqlClient.SqlClient,
) {
  const principal = caller(scope);
  if (!principal || !runtime) return [];
  const messages = items.filter(
    (item) =>
      item.visibility === "local" &&
      item.sourceThreadId === threadId &&
      item.messageId !== null &&
      item.status === "completed" &&
      item.text !== null &&
      !item.textTruncated,
  );
  const runIds = [...new Set(messages.flatMap(({ runId }) => (runId ? [runId] : [])))]
    .slice(-3)
    .reverse();
  if (!runIds.length) return [];
  const replies = yield* contributions(
    runtime,
    ThreadReadEvidence,
    { environmentId: scope.environmentId, projectId, threadId },
    { runIds },
    principal,
    scope.isSessionCurrent,
  );
  const summaries: Array<NonNullable<OrchestratorMcpThreadReadResult["summaries"]>[number]> = [];
  for (const { pluginId, value } of replies) {
    for (const { runId, text, sources } of value.summaries) {
      if (!runIds.includes(runId) || summaries.some((row) => row.runId === runId)) continue;
      // Apply the same disclosure policy as the timeline, including provider-only metadata.
      if (conversationEvidenceText(withoutWebhookUrlToken(text)) !== text) continue;
      const itemIds = [];
      for (const { messageId, digest } of sources) {
        const item = messages.find((row) => row.messageId === messageId && row.runId === runId);
        if (!item || item.text === null) break;
        const encoded = yield* encodeText(item.text).pipe(Effect.orElseSucceed(() => undefined));
        if (encoded === undefined) break;
        const hash = yield* crypto.digest(Digest.sha256, new TextEncoder().encode(encoded));
        if (Hex.encode(hash) !== digest) break;
        itemIds.push(item.itemId);
      }
      if (itemIds.length === sources.length) summaries.push({ pluginId, runId, text, itemIds });
    }
  }
  if (!summaries.length) return [];
  const allowed = yield* currentContributors(runtime, replies, sql, scope.isSessionCurrent);
  return summaries.filter(({ pluginId }) => allowed.has(pluginId));
});

/** Only after the native read has established a visible link on the caller's own thread. */
export const linkedWork = Effect.fn("LinkedWork.evidence")(function* (
  runtime: EvidenceRuntime | undefined,
  scope: McpInvocationScope,
  thread: {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly archivedAt: unknown;
    readonly deletedAt: unknown;
  },
  target: (typeof LinkedWorkReadEvidence.input.Type)["target"],
  paths: readonly string[] = [],
) {
  const principal = caller(scope);
  if (
    !principal ||
    scope.thread?.threadId !== thread.id ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    !scope.capabilities.has("project-code")
  )
    return {};
  const reviewPaths = [
    ...new Set(paths.filter((path) => path.length > 0 && path.length <= 512)),
  ].slice(0, 20);
  const replies = yield* contributions(
    runtime,
    LinkedWorkReadEvidence,
    { environmentId: scope.environmentId, projectId: thread.projectId, threadId: thread.id },
    { target, reviewPaths },
    principal,
    scope.isSessionCurrent,
  );
  const match = replies.find(({ value }) => value.recordedChanges.length > 0);
  return match
    ? {
        threadEvidence: {
          pluginId: match.pluginId,
          threadId: thread.id,
          recordedChanges: match.value.recordedChanges,
        },
      }
    : {};
});
