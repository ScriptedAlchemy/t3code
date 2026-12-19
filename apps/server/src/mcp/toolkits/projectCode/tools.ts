import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectCodeQueryInput,
  ProjectCodeQueryResult,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as FeatureRuntime from "../../../plugins/FeatureRuntime.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const ProjectCodeToolkit = Toolkit.make(
  Tool.make("t3_project_code_query", {
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [
      FeatureRuntime.FeatureRuntime,
      SecureRandom.SecureRandom,
      ThreadManagement.ThreadManagementService,
      McpInvocationContext.McpInvocationContext,
    ],
    description:
      "Query the project's code graph through the TraceDecay plugin before broad reads. Resolve projectId with t3_project_list and t3_project_read; threadId selects that thread's checkout (default: yours). Operations: bounded search, symbols, callers/callees, references, dependencies, impact, tests (reaching test files), affected (changed declarations, callers, reaching tests), path, status and freshness. Check digests, coverage, unresolved refs and edge evidence: static candidates aren't runtime proof. Unavailable until TraceDecay is installed and selected.",
    parameters: Schema.Struct({
      ...ProjectCodeQueryInput.fields,
      environmentId: OrchestratorMcpEnvironmentTarget,
    }),
    success: ProjectCodeQueryResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
);
