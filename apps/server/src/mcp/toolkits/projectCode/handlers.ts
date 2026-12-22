import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as CodeIntelligence from "../../../project/knowledge/CodeIntelligence.ts";
import { selectedThreadCodeReader } from "../../../project/knowledge/threadCodeReader.ts";
import * as FileHistory from "../../../project/knowledge/FileHistory.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { ProjectCodeToolkit } from "./tools.ts";

const queryFailure = (
  error: Effect.Error<ReturnType<CodeIntelligence.CodeIntelligence["Service"]["query"]>>,
) => {
  switch (error._tag) {
    case "CodeIntelligenceProjectNotFound":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The project is not available for code analysis.",
      });
    case "CodeIntelligenceThreadMismatch":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The selected thread does not belong to this project.",
      });
    case "CodeIntelligencePathOutsideCheckout":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The selected path is outside the registered project checkout.",
      });
    case "CodeIntelligenceInspectionFailed":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `The code graph query failed for '${error.path}' (${error.reason}).`,
      });
    default:
      return unavailable();
  }
};

const handlers = (
  reader: Effect.Success<typeof selectedThreadCodeReader>,
): McpToolAccess.Handlers<typeof ProjectCodeToolkit.tools> => ({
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
        const code = yield* CodeIntelligence.CodeIntelligence;
        let readThread;
        if (reader && input.threadId !== undefined) {
          const sessionId = scope.client?.sessionId ?? scope.thread?.providerSessionId;
          if (!sessionId || scope.client?.linked) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "A plugin code query requires a directly authenticated caller.",
            });
          }
          readThread = reader(
            scope.environmentId,
            {
              sessionId,
              scopes: scope.capabilities.has("orchestration")
                ? [AuthFilesystemReadScope, AuthOrchestrationReadScope]
                : [AuthFilesystemReadScope],
            },
            scope.isSessionCurrent,
          );
        }
        return yield* code.query(input, readThread).pipe(Effect.mapError(queryFailure));
      }),
  ),
  t3_project_file_history: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* readCaller();
      const history = yield* FileHistory.FileHistory;
      return yield* history.read(input).pipe(
        Effect.mapError((error) =>
          error._tag === "FileHistoryProjectNotFound"
            ? new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "The project is not available for file history.",
              })
            : unavailable(),
        ),
      );
    }),
  ),
});

export const layer = McpToolAccess.toLayer(
  ProjectCodeToolkit,
  Effect.map(selectedThreadCodeReader, handlers),
);
