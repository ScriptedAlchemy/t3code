import {
  ProjectCodeQueryResult,
  type ProjectCodeQuery as ProjectCodeQueryType,
  type ProjectCodeQueryInput as ProjectCodeQueryInputType,
  type ProjectCodeQueryResult as ProjectCodeQueryResultType,
} from "@t3tools/contracts/projectCode";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import type {
  ThreadCodePermissionDenied,
  ThreadCodePluginFailed,
  ThreadCodeReader,
} from "./threadCodeReader.ts";

export class CodeIntelligenceProjectNotFound extends Schema.TaggedError<CodeIntelligenceProjectNotFound>()(
  "CodeIntelligenceProjectNotFound",
  { projectId: Schema.String },
) {
  override get message(): string {
    return `Project ${this.projectId} is unavailable for code analysis.`;
  }
}

export class CodeIntelligenceThreadMismatch extends Schema.TaggedError<CodeIntelligenceThreadMismatch>()(
  "CodeIntelligenceThreadMismatch",
  { projectId: Schema.String, threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} does not belong to project ${this.projectId}.`;
  }
}

export class CodeIntelligenceInvalidResult extends Schema.TaggedError<CodeIntelligenceInvalidResult>()(
  "CodeIntelligenceInvalidResult",
  { projectId: Schema.String, threadId: Schema.NullOr(Schema.String), path: Schema.String },
) {
  override get message(): string {
    return `The code query plugin returned an invalid answer for '${this.path}'.`;
  }
}

/** Resolves a project or thread to its checkout and asks the selected plugin about it. */
export class CodeIntelligence extends Context.Service<
  CodeIntelligence,
  {
    readonly query: (
      input: ProjectCodeQueryInputType,
      read: ThreadCodeReader,
    ) => Effect.Effect<
      ProjectCodeQueryResultType,
      | CodeIntelligenceProjectNotFound
      | CodeIntelligenceThreadMismatch
      | CodeIntelligenceInvalidResult
      | ThreadCodePluginFailed
      | ThreadCodePermissionDenied
      | ProjectStore.ProjectStoreV2Error
      | ProjectionStore.ProjectionStoreV2Error
      | WorkspacePaths.WorkspacePathsError
    >;
  }
>()("t3/project/knowledge/CodeIntelligence") {}

const decodeResult = Schema.decodeUnknownOption(ProjectCodeQueryResult);

function normalizeQueryPaths(
  query: ProjectCodeQueryType,
  checkoutPath: string,
  workspacePaths: WorkspacePaths.WorkspacePaths["Service"],
): Effect.Effect<ProjectCodeQueryType, WorkspacePaths.WorkspacePathsError> {
  if (query.operation === "dependencies" || query.operation === "affected") {
    return workspacePaths
      .resolveRelativePathWithinRoot({
        workspaceRoot: checkoutPath,
        relativePath: query.filePath,
      })
      .pipe(
        Effect.map(({ relativePath }) => ({
          ...query,
          filePath: relativePath,
        })),
      );
  }
  if (
    query.operation === "callers" ||
    query.operation === "callees" ||
    query.operation === "references" ||
    query.operation === "impact" ||
    query.operation === "tests"
  ) {
    if (query.symbol.filePath === undefined) return Effect.succeed(query);
    return workspacePaths
      .resolveRelativePathWithinRoot({
        workspaceRoot: checkoutPath,
        relativePath: query.symbol.filePath,
      })
      .pipe(
        Effect.map(({ relativePath }) => ({
          ...query,
          symbol: {
            ...query.symbol,
            filePath: relativePath,
          },
        })),
      );
  }
  if (query.operation === "path") {
    const normalize = (symbol: typeof query.from) =>
      symbol.filePath === undefined
        ? Effect.succeed(symbol)
        : workspacePaths
            .resolveRelativePathWithinRoot({
              workspaceRoot: checkoutPath,
              relativePath: symbol.filePath,
            })
            .pipe(Effect.map(({ relativePath }) => ({ ...symbol, filePath: relativePath })));
    return Effect.all([normalize(query.from), normalize(query.to)]).pipe(
      Effect.map(([from, to]) => ({ ...query, from, to })),
    );
  }
  if (query.operation === "symbols" && query.filePath !== undefined) {
    return workspacePaths
      .resolveRelativePathWithinRoot({
        workspaceRoot: checkoutPath,
        relativePath: query.filePath,
      })
      .pipe(
        Effect.map(({ relativePath }) => ({
          ...query,
          filePath: relativePath,
        })),
      );
  }
  return Effect.succeed(query);
}

const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;

  const resolveCheckout = Effect.fn("CodeIntelligence.resolveCheckout")(function* (
    input: Pick<ProjectCodeQueryInputType, "projectId" | "threadId">,
  ) {
    const projectOption = yield* projects.get(input.projectId);
    if (Option.isNone(projectOption) || projectOption.value.deletedAt !== null) {
      return yield* new CodeIntelligenceProjectNotFound({ projectId: input.projectId });
    }
    let registeredRoot = projectOption.value.workspaceRoot;
    if (input.threadId !== undefined) {
      const thread = yield* threads.getThread(input.threadId);
      if (thread.projectId !== input.projectId) {
        return yield* new CodeIntelligenceThreadMismatch({
          projectId: input.projectId,
          threadId: input.threadId,
        });
      }
      registeredRoot = thread.worktreePath ?? registeredRoot;
    }
    return yield* workspacePaths.normalizeWorkspaceRoot(registeredRoot);
  });

  const query: CodeIntelligence["Service"]["query"] = Effect.fn("CodeIntelligence.query")(
    function* (input, read) {
      const checkoutPath = yield* resolveCheckout(input);
      const normalizedQuery = yield* normalizeQueryPaths(input.query, checkoutPath, workspacePaths);
      const value = yield* read({
        projectId: input.projectId,
        threadId: input.threadId,
        checkoutPath,
        query: normalizedQuery,
      });
      const decoded = decodeResult(value);
      if (
        Option.isNone(decoded) ||
        decoded.value.operation !== normalizedQuery.operation ||
        decoded.value.checkoutPath !== checkoutPath
      )
        return yield* new CodeIntelligenceInvalidResult({
          projectId: input.projectId,
          threadId: input.threadId ?? null,
          path: checkoutPath,
        });
      return decoded.value;
    },
  );

  return CodeIntelligence.of({ query });
});

export const layer = Layer.effect(CodeIntelligence, make);
