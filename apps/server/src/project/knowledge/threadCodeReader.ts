import {
  AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  fitsPluginOperation,
  PLUGIN_OPERATION_MAX_BYTES,
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
  type PluginOperationError,
  PluginOperationJson,
} from "@t3tools/contracts/plugins";
import {
  ProjectCodeFailureDetail,
  ProjectCodePluginFailure,
  type ProjectCodeQuery,
  type ProjectFileHistoryInput,
  type ProjectFileHistoryResult,
} from "@t3tools/contracts/projectCode";
import { CodeLineageEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureServiceError,
  type FeatureProjectWorktrees,
} from "@t3tools/plugin-api/feature-services";
import { isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { contributions } from "../../plugins/NativeEvidence.ts";
import * as IntelligencePlugins from "../../plugins/IntelligencePlugins.ts";
import * as FeatureRuntime from "../../plugins/FeatureRuntime.ts";

// PR Lens stops waiting for a code query after 30 seconds.
// Ending well before that lets it show why the query failed, even on a slow connection.
const CODE_QUERY_DEADLINE_MS = 18_000;
// Selecting the checkout comes first, and both still fit in those 30 seconds.
const REPOSITORY_DEADLINE_MS = 8_000;

const decodeQuery = Schema.decodeUnknownEffect(PluginOperationJson);

// The project worker answers with this when it gives up, for example when Git is too slow.
const decodeUnavailable = Schema.decodeUnknownOption(
  Schema.Struct({
    state: Schema.Literal("unavailable"),
    cause: Schema.optionalKey(Schema.String),
  }),
);

const decodeFailure = Schema.decodeUnknownOption(
  Schema.Struct({ state: Schema.Literal("unavailable"), ...ProjectCodeFailureDetail.fields }),
  { onExcessProperty: "error" },
);

const advice = {
  timeout: "did not answer in time. Retry, or use a narrower query.",
  stale: "saw the checkout change while reading it. Retry when edits have settled.",
  missing: "could not find the requested file or symbol. Check the selector and checkout.",
  "invalid-input": "rejected the query. Check the operation and its arguments.",
  unreadable: "could not read the requested file. Check its permissions and encoding.",
  limit: "reached a size limit. Narrow the query or lower the limit.",
  internal: "encountered an internal error. Report the failure to the plugin maintainer.",
} satisfies Record<ProjectCodeFailureDetail["cause"], string>;

export const installCodePlugin = () =>
  "No code search plugin is selected. Choose one in Settings → Plugins, then restart the server. Until then, search the files directly.";

/** What to tell an agent or an operator about a plugin that gave no answer. */
const describePluginFailure = (pluginId: string, failure: ProjectCodePluginFailure) => {
  if (pluginId === IntelligencePlugins.unreadable)
    return "T3 Code could not read intelligence.json at startup. Check Settings → Plugins on the server and restart.";
  const plugin = `Code query plugin '${pluginId}'`;
  const setting = "Check Settings → Plugins or T3CODE_PROJECT_CODE_PLUGIN on this server.";
  switch (failure) {
    case "timed-out":
      return `${plugin} did not answer in time. Retry, or use a narrower query.`;
    case "too-large":
      return `${plugin} found more than fits in one answer (at most ${PLUGIN_OPERATION_MAX_BYTES / 1024} KB). Retry with a lower limit.`;
    case "not-installed":
      return pluginId
        ? `${plugin} is not installed. ${setting} For now, search the files directly.`
        : installCodePlugin();
    case "not-running":
      return `${plugin} is installed but not running. It may be disabled or still starting. ${setting}`;
    case "no-code-query":
      return `${plugin} has no compatible 'code-query' operation. ${setting}`;
    case "thread-unavailable":
      return `${plugin} cannot read this thread. The thread or its project may be archived or deleted.`;
    case "plugin-error":
      return `${plugin} failed to answer this query.`;
  }
};

export class ThreadCodePluginFailed extends Schema.TaggedError<ThreadCodePluginFailed>()(
  "ThreadCodePluginFailed",
  {
    pluginId: Schema.String,
    checkoutPath: Schema.String,
    failure: ProjectCodePluginFailure,
    detail: Schema.optionalKey(ProjectCodeFailureDetail),
  },
) {
  get settingsUnavailable(): boolean {
    return this.pluginId === IntelligencePlugins.unreadable;
  }

  override get message(): string {
    if (this.detail) return `Code query plugin '${this.pluginId}' ${advice[this.detail.cause]}`;
    return describePluginFailure(this.pluginId, this.failure);
  }
}

export class ThreadCodePermissionDenied extends Schema.TaggedError<ThreadCodePermissionDenied>()(
  "ThreadCodePermissionDenied",
  { requiredScope: AuthEnvironmentScope },
) {
  override get message(): string {
    return `Plugin code queries need ${this.requiredScope} access.`;
  }
}

type CodeReadError = ThreadCodePluginFailed | ThreadCodePermissionDenied;

export type ThreadCodeReader = (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId | undefined;
  /** Reads this repository instead of the project root or the thread's own checkout. */
  readonly repositoryId?: string | undefined;
  readonly worktreeId?: string | undefined;
  readonly checkoutPath: string;
  readonly query: ProjectCodeQuery;
}) => Effect.Effect<unknown, CodeReadError>;

export interface CodeRepositoryScope {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId | undefined;
}

export interface CodeRepositoryReader {
  readonly worktrees: (
    scope: CodeRepositoryScope,
  ) => Effect.Effect<FeatureProjectWorktrees, CodeReadError | FeatureServiceError>;
  readonly resolveWorktree: (
    scope: CodeRepositoryScope,
    id: string,
  ) => Effect.Effect<string | undefined, CodeReadError | FeatureServiceError>;
  /** The registered repositories a query may select, or the one an id still selects. */
  readonly list: (
    scope: CodeRepositoryScope,
    repositoryId?: string,
  ) => Effect.Effect<
    ReadonlyArray<FeatureRuntime.BoundRepository>,
    CodeReadError | FeatureServiceError
  >;
  /**
   * The ones to choose from when the default folder is in no Git repository. Undefined when it is in
   * one, and when no plugin can read this scope, which the read itself then explains.
   */
  readonly choices: (
    scope: CodeRepositoryScope,
  ) => Effect.Effect<
    ReadonlyArray<FeatureRuntime.BoundRepository> | undefined,
    CodeReadError | FeatureServiceError
  >;
}

/** One caller's access to code: its plugin reads, and the repositories those may select. */
export interface CodeReader {
  readonly read: ThreadCodeReader;
  readonly repositories: CodeRepositoryReader;
}

const selection = Effect.gen(function* () {
  const pluginId = yield* IntelligencePlugins.codePlugin;
  const runtime = Option.getOrUndefined(yield* Effect.serviceOption(FeatureRuntime.FeatureRuntime));
  return { pluginId, runtime };
});

/** Looked up for each read: a slow plugin can finish starting after the reader is made. */
const findCodeQuery = (
  pluginId: string,
  runtime: FeatureRuntime.FeatureRuntime["Service"] | undefined,
) => {
  const installed = runtime?.catalog.find((entry) => entry.pluginId === pluginId);
  if (
    runtime &&
    installed?.available &&
    installed.generation &&
    installed.operations.some(IntelligencePlugins.isCodeQuery)
  ) {
    const { releaseId, generation } = installed;
    const isCurrent = () =>
      runtime.catalog.some(
        (entry) =>
          entry.pluginId === pluginId &&
          entry.releaseId === releaseId &&
          entry.generation === generation &&
          entry.available,
      );
    return { runtime, provider: { pluginId, releaseId, generation }, isCurrent };
  }
  const problem: ProjectCodePluginFailure = !installed
    ? "not-installed"
    : installed.available === false
      ? "not-running"
      : "no-code-query";
  return { problem, startup: installed?.startup?.status };
};

/** Run once at startup. `selectedThreadCodeReader` runs again for every WebSocket session. */
export const warnUnusableThreadCodePlugin = Effect.gen(function* () {
  const { pluginId, runtime } = yield* selection;
  if (pluginId === undefined) return;
  const { problem, startup } = findCodeQuery(pluginId, runtime);
  if (problem === undefined || startup === "starting" || startup === "waiting") return;
  yield* Effect.logWarning(`Code queries will fail. ${describePluginFailure(pluginId, problem)}`);
});

export const selectedThreadCodeReader = Effect.gen(function* () {
  const { pluginId, runtime: features } = yield* selection;

  const bind = (
    environmentId: EnvironmentId,
    principal: FeatureRuntime.FeaturePrincipal,
    isSessionCurrent?: Effect.Effect<boolean>,
  ): CodeReader => {
    const failed = (
      checkoutPath: string,
      failure: ProjectCodePluginFailure,
      detail?: ProjectCodeFailureDetail,
    ) =>
      new ThreadCodePluginFailed({
        pluginId: pluginId ?? "",
        checkoutPath,
        failure,
        ...(detail && { detail }),
      });
    const authorize = Effect.gen(function* () {
      // A session that has ended holds no scope.
      const held =
        isSessionCurrent === undefined || (yield* isSessionCurrent) ? principal.scopes : [];
      const requiredScope = [AuthFilesystemReadScope, AuthOrchestrationReadScope].find(
        (scope) => !held.includes(scope),
      );
      if (requiredScope !== undefined)
        return yield* new ThreadCodePermissionDenied({ requiredScope });
    });
    const sessionCurrent = isSessionCurrent ?? Effect.succeed(true);
    const read = Effect.fn("CodeIntelligence.readThreadCode")(function* (
      input: Parameters<ThreadCodeReader>[0],
    ) {
      const fail = (failure: ProjectCodePluginFailure) => failed(input.checkoutPath, failure);
      const workerFailure = (value: unknown) => {
        const decoded = decodeFailure(value);
        if (Option.isSome(decoded)) {
          const { cause, retryable } = decoded.value;
          if (retryable !== (cause === "timeout" || cause === "stale")) return fail("plugin-error");
          return failed(input.checkoutPath, cause === "timeout" ? "timed-out" : "plugin-error", {
            cause,
            retryable,
          });
        }
        const legacy = decodeUnavailable(value);
        return fail(
          Option.isSome(legacy) && legacy.value.cause === "timeout" ? "timed-out" : "plugin-error",
        );
      };
      if (pluginId === undefined) return yield* fail("not-installed");
      yield* authorize;
      const found = findCodeQuery(pluginId, features);
      if (found.problem !== undefined) return yield* fail(found.problem);
      const { runtime, provider, isCurrent } = found;
      const toFailure = (error: PluginOperationError): ProjectCodePluginFailure => {
        if (error.resultTooLarge) return "too-large";
        if (error.code === "deadline") return "timed-out";
        if (error.code === "invalid-scope") return "thread-unavailable";
        return isCurrent() ? "plugin-error" : "not-running";
      };
      const { projectId, threadId, repositoryId, worktreeId } = input;
      if (worktreeId !== undefined || repositoryId !== undefined || threadId === undefined) {
        const request = yield* decodeQuery({ projectCode: input.query }).pipe(
          Effect.mapError(() => fail("plugin-error")),
        );
        // Explicit selectors go to the admitted worker. Only the default thread read uses thread evidence.
        const reply =
          worktreeId !== undefined || repositoryId !== undefined
            ? runtime
                .bindRepositories(
                  provider,
                  { environmentId, projectId, threadId },
                  principal,
                  sessionCurrent,
                )
                .pipe(
                  Effect.flatMap(({ query, worktrees }) =>
                    worktreeId === undefined
                      ? query("project", "engine", request, repositoryId!)
                      : (worktrees?.queryProjectWorktree(
                          "project",
                          "engine",
                          request,
                          worktreeId,
                        ) ?? Effect.fail(new FeatureServiceError({ reason: "unavailable" }))),
                  ),
                )
            : runtime.queryProjectRoot(
                provider,
                { type: "project", environmentId, projectId },
                principal,
                sessionCurrent,
                "project",
                "engine",
                request,
              );
        const result = yield* reply.pipe(
          Effect.mapError(() => fail(isCurrent() ? "plugin-error" : "not-running")),
        );
        yield* authorize;
        if (!isCurrent()) return yield* fail("not-running");
        if (!fitsPluginOperation(result)) return yield* fail("too-large");
        const unavailable = decodeUnavailable(result);
        if (Option.isSome(unavailable)) return yield* workerFailure(result);
        return result;
      }
      const result = yield* runtime
        .invoke(
          {
            ...provider,
            operationId: IntelligencePlugins.codeQuery.localId,
            operationVersion: IntelligencePlugins.codeQuery.version,
            requestId: SecureRandom.uuidV4Unsafe(),
            scope: { environmentId, projectId, threadId },
            input: yield* decodeQuery(input.query).pipe(
              Effect.mapError(() => fail("plugin-error")),
            ),
            deadlineMs: CODE_QUERY_DEADLINE_MS,
          },
          principal,
        )
        .pipe(
          Effect.tapError(({ code }) =>
            Effect.logWarning("Thread code plugin query failed", {
              pluginId,
              threadId: input.threadId,
              code,
            }),
          ),
          Effect.mapError((error) =>
            error.code === "plugin-error" && toFailure(error) === "plugin-error"
              ? workerFailure(error.pluginError)
              : fail(toFailure(error)),
          ),
        );
      yield* authorize;
      if (!isCurrent()) return yield* fail("not-running");
      return result.value;
    });
    const bindRepositories = Effect.fn("CodeIntelligence.bindRepositories")(function* (
      scope: CodeRepositoryScope,
    ) {
      if (pluginId === undefined) return yield* failed("", "not-installed");
      yield* authorize;
      const found = findCodeQuery(pluginId, features);
      if (found.problem !== undefined) return yield* failed("", found.problem);
      return yield* found.runtime.bindRepositories(
        found.provider,
        { environmentId, ...scope },
        principal,
        sessionCurrent,
      );
    });
    const withDeadline =
      (checkoutPath: string, duration: number) =>
      <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration,
            orElse: () => Effect.fail(failed(checkoutPath, "timed-out")),
          }),
        );
    return {
      read: (input) =>
        read(input).pipe(
          withDeadline(
            input.checkoutPath,
            input.worktreeId ? PLUGIN_OPERATION_MAX_DEADLINE_MS : CODE_QUERY_DEADLINE_MS,
          ),
        ),
      repositories: {
        worktrees: (scope) =>
          bindRepositories(scope).pipe(
            Effect.flatMap(
              ({ worktrees }) =>
                worktrees?.readProjectWorktrees ??
                Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
            ),
            Effect.tap(() => authorize),
            withDeadline("", PLUGIN_OPERATION_MAX_DEADLINE_MS),
          ),
        resolveWorktree: (scope, id) =>
          bindRepositories(scope).pipe(
            Effect.flatMap(({ resolveWorktree }) => resolveWorktree?.(id) ?? Effect.undefined),
            Effect.tap(() => authorize),
            withDeadline("", PLUGIN_OPERATION_MAX_DEADLINE_MS),
          ),
        list: (scope, repositoryId) =>
          bindRepositories(scope).pipe(
            Effect.flatMap(({ list }) => list(repositoryId)),
            Effect.tap(() => authorize),
            withDeadline("", REPOSITORY_DEADLINE_MS),
          ),
        choices: (scope) =>
          bindRepositories(scope).pipe(
            Effect.catchTags({
              ThreadCodePluginFailed: () => Effect.undefined,
              FeatureServiceError: () => Effect.undefined,
            }),
            Effect.flatMap((bound) =>
              bound ? bound.choices.pipe(Effect.tap(() => authorize)) : Effect.undefined,
            ),
            withDeadline("", REPOSITORY_DEADLINE_MS),
          ),
      },
    };
  };
  const withLineage = Effect.fn("FileHistory.withLineage")(function* (
    history: ProjectFileHistoryResult,
    input: ProjectFileHistoryInput,
    environmentId: EnvironmentId,
    principal: FeatureRuntime.FeaturePrincipal,
    current?: Effect.Effect<boolean>,
  ) {
    const { projectId, threadId, repositoryId } = input;
    if (!pluginId || !threadId || !features) return history;
    const selected = findCodeQuery(pluginId, features);
    if (selected.problem !== undefined) return history;
    let filePath = history.path;
    if (
      isAbsolutePath(filePath) ||
      filePath.split("/").some((part) => !part || part === "." || part === "..")
    )
      return history;
    if (repositoryId !== undefined) {
      // Checkpoints use the thread workspace. The provider reads relative to the chosen repository.
      const relative = yield* features
        .bindRepositories(
          selected.provider,
          { environmentId, projectId, threadId },
          principal,
          current ?? Effect.succeed(true),
        )
        .pipe(
          Effect.flatMap(({ checkoutPath, list }) =>
            list(repositoryId).pipe(
              Effect.map((entries) => {
                const repo = entries.find((entry) => entry.id === repositoryId);
                const base = checkoutPath.replace(/[/\\]+$/, "");
                return repo
                  ? workspaceRelativeFilePath(`${base}/${history.path}`, repo.root)
                  : null;
              }),
            ),
          ),
          Effect.timeout(1500),
          Effect.orElseSucceed(() => null),
        );
      if (!relative || relative === "." || !selected.isCurrent()) return history;
      filePath = relative;
    }
    const [reply] = yield* contributions(
      features,
      CodeLineageEvidence,
      { environmentId, projectId, threadId },
      { filePath, ...(repositoryId && { repository: repositoryId }) },
      principal,
      current,
      pluginId,
    );
    const result = reply?.value;
    if (
      !result ||
      result.filePath !== filePath ||
      result.repository !== repositoryId ||
      result.edits.some(
        (edit) =>
          edit.owner.threadId !== threadId ||
          (edit.filePath !== filePath &&
            !(edit.action === "rename" && edit.previousPath === filePath)),
      )
    )
      return history;
    const symbols = new Map(result.symbols.map((symbol) => [symbol.id, symbol.qualifiedName]));
    const verified =
      result.coverage.checkout === "verified" &&
      result.sourceDigest !== null &&
      symbols.size === result.symbols.length;
    let truncated = result.edits.length > 10;
    const edits = result.edits.slice(0, 10).map((edit) => {
      const names = new Set<string>();
      for (const hunk of edit.hunks) {
        if (!verified || edit.filePath !== filePath || hunk.state !== "matched") continue;
        for (const change of hunk.symbolChanges) {
          for (const id of change.symbolIds) {
            const name = symbols.get(id);
            if (!name || names.has(name)) continue;
            if (names.size === 8) truncated = true;
            else names.add(name);
          }
        }
      }
      return {
        itemId: edit.itemId,
        runId: edit.run?.id ?? null,
        action: edit.action,
        matchedSymbols: [...names],
      };
    });
    const lineage = {
      pluginId,
      threadId,
      revision: result.revision,
      sourceDigest: result.sourceDigest,
      edits,
      coverage: result.coverage.history,
      checkout: result.coverage.checkout,
      truncated,
      gaps: result.coverage.gaps,
    };
    // Many edits can reference one long name. Bound the expanded projection too.
    return fitsPluginOperation(lineage) ? { ...history, lineage } : history;
  });
  return { pluginId, bind, withLineage };
});
