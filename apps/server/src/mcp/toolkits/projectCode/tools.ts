import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  ProjectCodeQueryInput,
  ProjectCodeQueryLimit,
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

const worktrees = Schema.Struct({
  operation: Schema.Literal("worktrees"),
  worktrees: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      repositoryId: Schema.String,
      name: Schema.String,
      branch: Schema.NullOr(Schema.String),
      head: Schema.NullOr(Schema.String),
      branchUnknown: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  partial: Schema.Boolean,
  truncated: Schema.Boolean,
  observedAt: Schema.String,
  nextOffset: Schema.NullOr(Schema.Int),
});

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
      "Query code graph before broad reads. External/remote: give projectId. Branches do not select checkouts. List via query.operation worktrees (nextOffset to offset), then pass worktreeId or use repositoryId for folders. Static edges are candidates. Threads get compact graph summaries. Use format json for full records. dead-code needs filePath.",
    parameters: Schema.Struct({
      ...ProjectCodeQueryInput.fields,
      format: Schema.optional(Schema.Literals(["text", "json"])),
      projectId: Schema.optional(ProjectCodeQueryInput.fields.projectId),
      query: Schema.Union([
        ...ProjectCodeQueryInput.fields.query.members,
        Schema.Struct({
          operation: Schema.Literal("worktrees"),
          offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          limit: ProjectCodeQueryLimit,
        }),
      ]),
      worktreeId: Schema.optional(
        Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}\.[a-f0-9]{64}\.[a-f0-9]{64}$/)),
      ),
      repositoryId: Schema.optional(
        Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
      ),
      environmentId: OrchestratorMcpEnvironmentTarget,
    }),
    success: Schema.Union([
      ProjectCodeQueryResult.mapFields((fields) => ({
        ...fields,
        checkoutSource: Schema.optionalKey(
          Schema.Literals(["project", "thread", "repository", "worktree"]),
        ),
        threadBranch: Schema.optionalKey(Schema.NullOr(Schema.String)),
        worktreeId: Schema.optionalKey(Schema.String),
        revisionMismatch: Schema.optionalKey(Schema.Boolean),
      })),
      worktrees,
      Schema.Struct({ summary: Schema.String }),
    ]),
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
      "Find threads by project-relative path. Checkpoint presence is not authorship. Optional lineage shows thread edits, matched symbols and gaps.",
    parameters: Schema.Struct({
      ...ProjectFileHistoryInput.fields,
      environmentId: OrchestratorMcpEnvironmentTarget,
    }),
    success: ProjectFileHistoryResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
);
