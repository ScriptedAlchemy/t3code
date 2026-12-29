import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  ProjectCodeQueryInput,
  ProjectCodeQueryResult,
  ProjectFileHistoryInput,
  ProjectFileHistoryResult,
} from "@t3tools/contracts/projectCode";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";
import * as CodeIntelligence from "../../../project/knowledge/CodeIntelligence.ts";
import * as FileHistory from "../../../project/knowledge/FileHistory.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const ProjectCodeToolkit = Toolkit.make(
  Tool.make("t3_project_code_query", {
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [
      CodeIntelligence.CodeIntelligence,
      ThreadManagement.ThreadManagementService,
      McpInvocationContext.McpInvocationContext,
    ],
    description:
      "Query code graph before broad reads. Omit projectId and threadId for this thread’s checkout. Outside a thread or on a linked environment, supply projectId and optionally threadId for its worktree. Retry with repositoryId from the error, never a path. Operations: search, symbols, callers/callees, references, dependencies, impact, tests, affected, path, dead-code (filePath), status. Use freshness to compare without indexing. Check coverage, unresolved refs and edge evidence. Inspect source for partial or ambiguous results and stale files in sourceDigests. Static edges don't prove runtime behavior.",
    parameters: Schema.Struct({
      ...ProjectCodeQueryInput.fields,
      projectId: Schema.optional(ProjectCodeQueryInput.fields.projectId),
      repositoryId: Schema.optional(
        Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
      ),
      environmentId: OrchestratorMcpEnvironmentTarget,
    }),
    success: ProjectCodeQueryResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  Tool.make("t3_project_file_history", {
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [
      FileHistory.FileHistory,
      ThreadManagement.ThreadManagementService,
      McpInvocationContext.McpInvocationContext,
    ],
    description:
      "List threads with this project-relative path in a turn checkpoint, newest first. Checkpoints include all workspace changes since the last checkpoint, even from people or other threads; presence is not authorship.",
    parameters: Schema.Struct({
      ...ProjectFileHistoryInput.fields,
      environmentId: OrchestratorMcpEnvironmentTarget,
    }),
    success: ProjectFileHistoryResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
);
