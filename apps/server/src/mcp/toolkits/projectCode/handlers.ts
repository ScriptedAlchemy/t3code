import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ProjectCode from "../../../project/ProjectCode.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { ProjectCodeToolkit } from "./tools.ts";

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code, message }));

export const layer = McpToolAccess.toLayer(ProjectCodeToolkit, {
  t3_project_code_query: McpToolAccess.readsWithCapability(
    {
      capability: "project-code",
      denied: "This credential does not have filesystem:read access for project code queries.",
    },
    (input) =>
      Effect.gen(function* () {
        const { scope } = yield* readCaller();
        if (
          scope.thread !== undefined &&
          input.threadId !== undefined &&
          input.threadId !== scope.thread.threadId
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "thread_not_found",
            message: "The selected thread is not available to this credential.",
          });
        }
        const sessionId = scope.client?.sessionId ?? scope.thread?.providerSessionId;
        if (sessionId === undefined)
          return yield* failure("capability_denied", "Project code queries need an MCP caller.");
        return yield* ProjectCode.query(input, {
          environmentId: scope.environmentId,
          sessionId,
          // Both capabilities were checked above: project-code is filesystem:read.
          scopes: [AuthFilesystemReadScope, AuthOrchestrationReadScope],
          ...(scope.thread ? { threadId: scope.thread.threadId } : {}),
        }).pipe(
          Effect.catchTags({
            ProjectCodeUnavailable: (error) => failure("provider_unavailable", error.message),
            ProjectCodeThreadRequired: () =>
              failure("invalid_request", "Pass the threadId whose checkout to query."),
            ProjectCodeThreadMismatch: () =>
              failure(
                "invalid_request",
                "The selected thread is not an active thread of this project.",
              ),
            ProjectCodeQueryFailed: (error) =>
              failure(
                error.reason === "invalid-query" ? "invalid_request" : "orchestration_error",
                error.message,
              ),
          }),
        );
      }),
  ),
});
