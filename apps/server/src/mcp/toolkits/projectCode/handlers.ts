import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as CodeIntelligence from "../../../project/knowledge/CodeIntelligence.ts";
import {
  selectedThreadCodeReader,
  warnUnusableThreadCodePlugin,
} from "../../../project/knowledge/threadCodeReader.ts";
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
    case "ThreadCodePermissionDenied":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "ThreadCodePluginFailed":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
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
        const { scope, caller } = yield* readCaller();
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
        if (reader && (input.threadId !== undefined || reader.includeProject)) {
          if (
            input.threadId === undefined &&
            caller !== undefined &&
            (caller.projectId !== input.projectId || caller.archivedAt !== null)
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "A thread session can only query its own active project.",
            });
          }
          const sessionId = scope.client?.sessionId ?? scope.thread?.providerSessionId;
          if (!sessionId || scope.client?.linked) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "A plugin code query requires a directly authenticated caller.",
            });
          }
          readThread = reader.bind(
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
        const result = yield* code.query(input, readThread).pipe(Effect.mapError(queryFailure));
        // Digests are most of a large answer and agents never compare them. The empty string keeps
        // the result valid for a linked server that decodes it with the full schema.
        return {
          ...result,
          sourceDigests: result.sourceDigests
            .filter(({ verified }) => !verified)
            .map((source) => ({ ...source, digest: "" })),
        };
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
  warnUnusableThreadCodePlugin.pipe(Effect.andThen(selectedThreadCodeReader), Effect.map(handlers)),
);
