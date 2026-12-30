import {
  ProjectCodeQueryResult,
  type ProjectCodeQuery as ProjectCodeQueryType,
  type ProjectCodeQueryInput as ProjectCodeQueryInputType,
  type ProjectCodeQueryResult as ProjectCodeQueryResultType,
} from "@t3tools/contracts/projectCode";
import { FeatureServiceError } from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import type {
  CodeReader,
  CodeRepositoryScope,
  ThreadCodePermissionDenied,
  ThreadCodePluginFailed,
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

/** The query named no single checkout. Nothing was read, and `repositories` are the ones to name. */
export class CodeIntelligenceRepositoryRequired extends Schema.TaggedError<CodeIntelligenceRepositoryRequired>()(
  "CodeIntelligenceRepositoryRequired",
  {
    reason: Schema.Literals(["ambiguous", "unknown"]),
    owner: Schema.Literals(["project", "thread"]),
    repositories: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  },
) {
  override get message(): string {
    return this.reason === "ambiguous"
      ? `The ${this.owner} folder is not a Git repository, so there is no single checkout to query.`
      : `Nothing was queried: that repositoryId selects no repository registered for this ${this.owner}, or its checkout was replaced.`;
  }
}

export class CodeIntelligenceRepositoriesUnavailable extends Schema.TaggedError<CodeIntelligenceRepositoriesUnavailable>()(
  "CodeIntelligenceRepositoriesUnavailable",
  { unproven: Schema.Boolean },
) {
  override get message(): string {
    return this.unproven
      ? "T3 Code could not verify that this repository's folder belongs to it. Check Repositories in the project's settings."
      : "T3 Code could not read the repositories registered for this query. The project or thread may be archived, or a folder may have changed. Retry once edits have settled.";
  }
}

export class CodeIntelligenceWorktreeUnavailable extends Schema.TaggedError<CodeIntelligenceWorktreeUnavailable>()(
  "CodeIntelligenceWorktreeUnavailable",
  {},
) {
  override get message(): string {
    return "This worktree is unavailable. List worktrees again and choose an authorized worktreeId.";
  }
}

export interface CodeQueryInput extends ProjectCodeQueryInputType {
  /** A repository registered for this project or thread, instead of its default checkout. */
  readonly repositoryId?: string | undefined;
  readonly worktreeId?: string | undefined;
  readonly includeCheckout?: true;
}

/** Selects the one checkout a query may read, whoever asks, and has the selected plugin about it. */
export class CodeIntelligence extends Context.Service<
  CodeIntelligence,
  {
    readonly query: (
      input: CodeQueryInput,
      reader: CodeReader,
    ) => Effect.Effect<
      ProjectCodeQueryResultType & {
        readonly checkoutSource?: "project" | "thread" | "repository" | "worktree";
        readonly threadBranch?: string | null;
      },
      | CodeIntelligenceProjectNotFound
      | CodeIntelligenceThreadMismatch
      | CodeIntelligenceInvalidResult
      | CodeIntelligenceWorktreeUnavailable
      | CodeIntelligenceRepositoryRequired
      | CodeIntelligenceRepositoriesUnavailable
      | ThreadCodePluginFailed
      | ThreadCodePermissionDenied
      | ProjectStore.ProjectStoreV2Error
      | ProjectionStore.ProjectionStoreV2Error
      | WorkspacePaths.WorkspacePathsError
    >;
  }
>()("t3/project/knowledge/CodeIntelligence") {}

const isServiceError = Schema.is(FeatureServiceError);
const decodeResult = Schema.decodeUnknownOption(ProjectCodeQueryResult);

function normalizeQueryPaths(
  query: ProjectCodeQueryType,
  checkoutPath: string,
  workspacePaths: WorkspacePaths.WorkspacePaths["Service"],
): Effect.Effect<ProjectCodeQueryType, WorkspacePaths.WorkspacePathsError> {
  if (
    query.operation === "dependencies" ||
    query.operation === "affected" ||
    query.operation === "dead-code"
  ) {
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

const readable = <A, E>(read: Effect.Effect<A, E | FeatureServiceError>) =>
  read.pipe(
    Effect.mapError((error) =>
      isServiceError(error)
        ? new CodeIntelligenceRepositoriesUnavailable({
            unproven: error.reason === "unproven-checkout",
          })
        : error,
    ),
  );

const repositoryRequired = (
  reason: CodeIntelligenceRepositoryRequired["reason"],
  { threadId }: CodeRepositoryScope,
  repositories: ReadonlyArray<{ readonly id: string; readonly name: string }>,
) =>
  new CodeIntelligenceRepositoryRequired({
    reason,
    owner: threadId === undefined ? "project" : "thread",
    // A name that looks like a path would disclose the checkout location.
    repositories: repositories.map(({ id, name }) => ({
      id,
      name: /[/\\]/.test(name) ? "Repository" : name,
    })),
  });

const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;

  const resolveCheckout = Effect.fn("CodeIntelligence.resolveCheckout")(function* (
    input: CodeQueryInput,
    repositories: CodeReader["repositories"],
  ) {
    const projectOption = yield* projects.get(input.projectId);
    if (Option.isNone(projectOption) || projectOption.value.deletedAt !== null) {
      return yield* new CodeIntelligenceProjectNotFound({ projectId: input.projectId });
    }
    let registeredRoot = projectOption.value.workspaceRoot;
    let threadBranch: string | null = null;
    let threadCheckout = false;
    if (input.threadId !== undefined) {
      const thread = yield* threads.getThread(input.threadId);
      if (thread.projectId !== input.projectId) {
        return yield* new CodeIntelligenceThreadMismatch({
          projectId: input.projectId,
          threadId: input.threadId,
        });
      }
      threadBranch = thread.branch;
      threadCheckout = thread.worktreePath !== null;
      registeredRoot = thread.worktreePath ?? registeredRoot;
    }
    // Fork-only: upstream has no plugin code queries. Keep this selection in upstream syncs until
    // upstream resolves the same registered repository and thread worktree. Without it, a
    // multi-repository workspace gets a Git error or an answer about the wrong checkout.
    const scope = { projectId: input.projectId, threadId: input.threadId };
    if (input.worktreeId !== undefined) {
      const root = yield* repositories.resolveWorktree(scope, input.worktreeId).pipe(readable);
      if (!root || input.repositoryId !== undefined)
        return yield* new CodeIntelligenceWorktreeUnavailable({});
      return { checkoutPath: root, checkoutSource: "worktree" as const, threadBranch };
    }
    if (input.repositoryId === undefined) {
      const checkoutPath = yield* workspacePaths.normalizeWorkspaceRoot(registeredRoot);
      const choices = yield* repositories.choices(scope).pipe(readable);
      if (choices !== undefined) return yield* repositoryRequired("ambiguous", scope, choices);
      return {
        checkoutPath,
        checkoutSource: threadCheckout ? ("thread" as const) : ("project" as const),
        threadBranch,
      };
    }
    const [selected] = yield* repositories.list(scope, input.repositoryId).pipe(readable);
    if (selected === undefined)
      return yield* repositoryRequired(
        "unknown",
        scope,
        yield* repositories.list(scope).pipe(readable),
      );
    return { checkoutPath: selected.root, checkoutSource: "repository" as const, threadBranch };
  });

  const query: CodeIntelligence["Service"]["query"] = Effect.fn("CodeIntelligence.query")(
    function* (input, { read, repositories }) {
      const { projectId, threadId, repositoryId } = input;
      const { checkoutPath, checkoutSource, threadBranch } = yield* resolveCheckout(
        input,
        repositories,
      );
      const normalizedQuery = yield* normalizeQueryPaths(input.query, checkoutPath, workspacePaths);
      const value = yield* read({
        projectId,
        threadId,
        repositoryId,
        worktreeId: input.worktreeId,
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
      return input.includeCheckout
        ? { ...decoded.value, checkoutSource, threadBranch }
        : decoded.value;
    },
  );

  return CodeIntelligence.of({ query });
});

export const layer = Layer.effect(CodeIntelligence, make);
