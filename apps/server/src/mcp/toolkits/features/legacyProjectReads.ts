import {
  AuthOrchestrationReadScope,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectCodeQueryInput,
  ProjectCodeQueryResult,
  ProjectFileHistoryInput,
  ProjectFileHistoryResult,
  ProjectKnowledgeReadSourceInput,
  ProjectKnowledgeSearchInput,
  ProjectKnowledgeSearchResult,
  ProjectKnowledgeSource,
  type ProjectId,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as LegacyProjectReads from "../../../project/LegacyProjectReads.ts";
import * as FeatureRuntime from "../../../plugins/FeatureRuntime.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";

const denied = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This read requires the caller's project in this environment.",
});
const localOnly = () => Effect.fail(denied);
const localCaller = Effect.fn("LegacyProjectReads.localCaller")(function* (projectId: ProjectId) {
  const { scope, caller } = yield* readCaller();
  if (
    scope.client?.linked ||
    (caller && caller.projectId !== projectId) ||
    (!scope.client && !caller)
  )
    return yield* denied;
  return scope;
});

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
};
const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagement.ThreadManagementService,
] as const;
export const codeToolkit = Toolkit.make(
  Tool.make("t3_project_code_query", {
    ...shared,
    dependencies: [...dependencies, FeatureRuntime.FeatureRuntime, SecureRandom.SecureRandom],
    description:
      "Query the code graph in the calling thread’s project. Pass its threadId for a worktree. Check coverage and source digests before relying on static caller or test candidates.",
    parameters: Schema.Struct({
      ...ProjectCodeQueryInput.fields,
      environmentId: OrchestratorMcpEnvironmentTarget,
    }),
    success: ProjectCodeQueryResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
export const codeHandlers = McpToolAccess.toLayer(codeToolkit, {
  t3_project_code_query: McpToolAccess.reads(
    Effect.fn("LegacyProjectReads.codeTool")(function* (input: ProjectCodeQueryInput) {
      const scope = yield* localCaller(input.projectId);
      if (
        scope.client ||
        !scope.thread ||
        !scope.featureRead ||
        (input.threadId && input.threadId !== scope.thread.threadId)
      )
        return yield* denied;
      const checkout = yield* scope.featureRead.prepare;
      if (!checkout) return yield* denied;
      return yield* LegacyProjectReads.query(
        input,
        scope.environmentId,
        {
          sessionId: scope.thread.providerSessionId,
          scopes: [AuthOrchestrationReadScope],
        },
        scope.thread.threadId,
      ).pipe(
        Effect.provideService(McpInvocationContext.FeatureCheckoutRead, checkout),
        Effect.mapError(unavailable),
      );
    }),
    { checkRemote: localOnly },
  ),
});

export const recordsToolkit = Toolkit.make(
  Tool.make("t3_project_file_history", {
    ...shared,
    dependencies: [...dependencies, SqlClient.SqlClient],
    description:
      "List threads whose checkpoints contain a project-relative path, newest first. A checkpoint can include edits by anyone sharing that checkout.",
    parameters: Schema.Struct({
      ...ProjectFileHistoryInput.fields,
      environmentId: OrchestratorMcpEnvironmentTarget,
    }),
    success: ProjectFileHistoryResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, () => !McpInvocationContext.linkedCallersOnly()),
  Tool.make("t3_knowledge_search", {
    ...shared,
    dependencies: [...dependencies, SqlClient.SqlClient, ThreadSearch.ThreadSearch],
    description:
      "Search active project conversations. Verify matches with t3_knowledge_read_source. Legacy fact ranking and reinforcement are unavailable.",
    parameters: Schema.Struct({
      ...ProjectKnowledgeSearchInput.fields,
      environmentId: OrchestratorMcpEnvironmentTarget,
    }).annotate({ parseOptions: { onExcessProperty: "error" } }),
    success: ProjectKnowledgeSearchResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, () => !McpInvocationContext.linkedCallersOnly()),
  Tool.make("t3_knowledge_read_source", {
    ...shared,
    dependencies: [...dependencies, SqlClient.SqlClient, Digest.Digest],
    description:
      "Read a canonical project message. Pass the citation digest to withhold changed text.",
    parameters: Schema.Struct({
      ...ProjectKnowledgeReadSourceInput.fields,
      environmentId: OrchestratorMcpEnvironmentTarget,
    }),
    success: ProjectKnowledgeSource,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, () => !McpInvocationContext.linkedCallersOnly()),
);
export const recordsHandlers = McpToolAccess.toLayer(recordsToolkit, {
  t3_project_file_history: McpToolAccess.reads(
    (input) =>
      localCaller(input.projectId).pipe(
        Effect.andThen(LegacyProjectReads.fileHistory(input).pipe(Effect.mapError(unavailable))),
      ),
    { checkRemote: localOnly },
  ),
  t3_knowledge_search: McpToolAccess.reads(
    (input) =>
      localCaller(input.projectId).pipe(
        Effect.andThen(LegacyProjectReads.search(input).pipe(Effect.mapError(unavailable))),
      ),
    { checkRemote: localOnly },
  ),
  t3_knowledge_read_source: McpToolAccess.reads(
    (input) =>
      localCaller(input.projectId).pipe(
        Effect.andThen(LegacyProjectReads.readSource(input).pipe(Effect.mapError(unavailable))),
      ),
    { checkRemote: localOnly },
  ),
});
