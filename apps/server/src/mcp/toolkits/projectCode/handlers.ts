import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PLUGIN_OPERATION_MAX_DEADLINE_MS } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as CodeIntelligence from "../../../project/knowledge/CodeIntelligence.ts";
import {
  installCodePlugin,
  selectedThreadCodeReader,
  warnUnusableThreadCodePlugin,
} from "../../../project/knowledge/threadCodeReader.ts";
import * as FileHistory from "../../../project/knowledge/FileHistory.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { presentCode } from "./summary.ts";
import { ProjectCodeToolkit } from "./tools.ts";
import { worktreePage } from "./worktreePage.ts";

const describeRepositories = ({
  owner,
  repositories,
}: CodeIntelligence.CodeIntelligenceRepositoryRequired) => {
  if (repositories.length === 0)
    return `No readable Git repository is registered for this ${owner}. Add one to the project in T3 Code, or search the files directly.`;
  // The host already bounds the eligible folders. A second cutoff strands IDs on retry.
  return [
    `Retry with the repositoryId of the one you mean. These ids work only for this ${owner}:`,
    ...repositories.map(({ id, name }) => `- ${name}: ${id}`),
  ].join("\n");
};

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
    case "WorkspacePathOutsideRootError":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The selected path is outside the registered project checkout.",
      });
    case "ThreadCodePermissionDenied":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "CodeIntelligenceWorktreeUnavailable":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "CodeIntelligenceRepositoryRequired":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `${error.message} ${describeRepositories(error)}`,
      });
    case "CodeIntelligenceRepositoriesUnavailable":
    case "CodeIntelligenceInvalidResult":
    case "ThreadCodePluginFailed":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
    default:
      return unavailable();
  }
};

const handlers = (
  reader: Effect.Success<typeof selectedThreadCodeReader>,
): McpToolAccess.Handlers<typeof ProjectCodeToolkit.tools> => ({
  t3_project_code_query: McpToolAccess.afterForwarding(
    McpToolAccess.readsWithCapability(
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
          if (reader.pluginId === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: installCodePlugin(),
            });
          }
          const projectId = input.projectId ?? caller?.projectId;
          if (projectId === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Supply projectId when querying code outside a T3 thread.",
            });
          }
          if (caller && (caller.projectId !== projectId || caller.archivedAt !== null)) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message:
                "A thread session can only query its own active project. Omit projectId and threadId for this thread’s checkout.",
            });
          }
          const sessionId = scope.client?.sessionId ?? scope.thread?.providerSessionId;
          if (
            !sessionId ||
            (scope.client?.linked === true && scope.isSessionCurrent === undefined)
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "A plugin code query requires an authenticated caller.",
            });
          }
          const codeReader = reader.bind(
            scope.environmentId,
            {
              sessionId,
              scopes: scope.capabilities.has("orchestration")
                ? [AuthFilesystemReadScope, AuthOrchestrationReadScope]
                : [AuthFilesystemReadScope],
            },
            scope.isSessionCurrent,
          );
          const threadId =
            input.threadId ?? (input.projectId === undefined ? caller?.id : undefined);
          const { query, worktreeId, repositoryId } = input;
          if (
            (worktreeId && repositoryId) ||
            (query.operation === "worktrees" && (worktreeId || repositoryId))
          )
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "List worktrees without selectors. For graph reads, choose either worktreeId or repositoryId.",
            });
          if (query.operation === "worktrees") {
            const listing = yield* codeReader.repositories.worktrees({ projectId, threadId }).pipe(
              Effect.mapError((error) =>
                error._tag === "FeatureServiceError"
                  ? new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message:
                        "The selected plugin or session cannot list this project's worktrees.",
                    })
                  : queryFailure(error),
              ),
            );
            const { end, nextOffset } = worktreePage(
              listing.worktrees.length,
              query.offset,
              query.limit,
            );
            return {
              ...listing,
              operation: "worktrees" as const,
              worktrees: listing.worktrees.slice(query.offset ?? 0, end),
              nextOffset,
            };
          }
          const read = code
            .query({ ...input, query, projectId, threadId, includeCheckout: true }, codeReader)
            .pipe(Effect.mapError(queryFailure));
          const result = yield* worktreeId
            ? read.pipe(
                Effect.timeoutOrElse({
                  duration: PLUGIN_OPERATION_MAX_DEADLINE_MS,
                  orElse: () =>
                    Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message:
                          "The linked checkout query timed out. Check freshness or narrow the query.",
                      }),
                    ),
                }),
              )
            : read;
          // Digests are most of a large answer and agents never compare them. The empty string keeps
          // the result valid for a linked server that decodes it with the full schema.
          const answer = {
            ...result,
            ...(worktreeId && { worktreeId }),
            ...(result.index?.headCommit &&
              result.index.indexedCommit &&
              result.index.headCommit !== result.index.indexedCommit && {
                revisionMismatch: true,
              }),
            sourceDigests: result.sourceDigests
              .filter(({ verified }) => !verified)
              .map((source) => ({ ...source, digest: "" })),
          };
          return scope.client?.linked ? answer : presentCode(answer, input.format, !!scope.thread);
        }),
    ),
    (input, _environmentId, result) =>
      Effect.map(McpInvocationContext.McpInvocationContext, (scope) =>
        presentCode(result, input.format, !!scope.thread),
      ),
  ),
  t3_project_file_history: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { scope, caller } = yield* readCaller();
      const history = yield* FileHistory.FileHistory;
      const result = yield* history.read(input).pipe(
        Effect.mapError((error) =>
          error._tag === "FileHistoryProjectNotFound"
            ? new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "The project is not available for file history.",
              })
            : unavailable(),
        ),
      );
      const sessionId = scope.thread?.providerSessionId ?? scope.client?.sessionId;
      if (
        !sessionId ||
        scope.client?.linked ||
        !scope.capabilities.has("project-code") ||
        !scope.capabilities.has("orchestration") ||
        (scope.thread &&
          (!caller ||
            caller.projectId !== input.projectId ||
            caller.archivedAt !== null ||
            (input.threadId && input.threadId !== caller.id)))
      )
        return result;
      return yield* reader.withLineage(
        result,
        { ...input, threadId: input.threadId ?? caller?.id },
        scope.environmentId,
        { sessionId, scopes: [AuthFilesystemReadScope, AuthOrchestrationReadScope] },
        scope.isSessionCurrent,
      );
    }),
  ),
});

export const layer = McpToolAccess.toLayer(
  ProjectCodeToolkit,
  warnUnusableThreadCodePlugin.pipe(Effect.andThen(selectedThreadCodeReader), Effect.map(handlers)),
);
