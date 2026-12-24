import {
  AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  fitsPluginOperation,
  PLUGIN_OPERATION_MAX_BYTES,
  type PluginOperationError,
  ProjectCodePluginFailure,
  type ProjectCodeQuery,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as IntelligencePlugins from "../../plugins/IntelligencePlugins.ts";
import * as FeatureRuntime from "../../plugins/FeatureRuntime.ts";

// PR Lens stops waiting for a code query after 30 seconds.
// Ending well before that lets it show why the query failed, even on a slow connection.
const CODE_QUERY_DEADLINE_MS = 18_000;

/** What to tell an agent or an operator about a plugin that gave no answer. */
const describePluginFailure = (pluginId: string, failure: ProjectCodePluginFailure) => {
  if (pluginId === IntelligencePlugins.unreadable)
    return "T3 Code could not read intelligence.json at startup. Check Settings → Plugins on the server and restart.";
  const plugin = `Code query plugin '${pluginId}'`;
  const setting =
    "Check Settings → Plugins or T3CODE_PROJECT_CODE_PLUGIN and T3CODE_THREAD_CODE_PLUGIN on this server.";
  switch (failure) {
    case "timed-out":
      return `${plugin} did not answer within ${CODE_QUERY_DEADLINE_MS / 1000} seconds. Retry with a narrower query.`;
    case "too-large":
      return `${plugin} found more than fits in one answer (at most ${PLUGIN_OPERATION_MAX_BYTES / 1024} KB). Retry with a lower limit.`;
    case "not-installed":
      return `${plugin} is not installed. ${setting}`;
    case "not-running":
      return `${plugin} is installed but not running. It may be disabled or still starting. ${setting}`;
    case "no-code-query":
      return `${plugin} has no compatible 'code-query' tool. ${setting}`;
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
  },
) {
  get settingsUnavailable(): boolean {
    return this.pluginId === IntelligencePlugins.unreadable;
  }

  override get message(): string {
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

export type ThreadCodeReader = (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId | undefined;
  readonly checkoutPath: string;
  readonly query: ProjectCodeQuery;
}) => Effect.Effect<unknown, ThreadCodePluginFailed | ThreadCodePermissionDenied>;

const selection = Effect.gen(function* () {
  const configured = yield* IntelligencePlugins.codePlugin;
  if (!configured) return undefined;
  const runtime = Option.getOrUndefined(yield* Effect.serviceOption(FeatureRuntime.FeatureRuntime));
  return { ...configured, runtime };
});

/** Looked up for each read: a slow plugin can finish starting after the reader is made. */
const findCodeQuery = (
  pluginId: string,
  runtime: FeatureRuntime.FeatureRuntime["Service"] | undefined,
) => {
  const tool = runtime?.tools.find(
    (entry) =>
      entry.pluginId === pluginId &&
      entry.declaration.localId === "code-query" &&
      entry.declaration.access === "read" &&
      entry.declaration.operationId === "code-query" &&
      entry.version === "1",
  );
  if (runtime && tool) return { runtime, tool };
  const installed = runtime?.catalog.find((entry) => entry.pluginId === pluginId);
  const problem: ProjectCodePluginFailure = !installed
    ? "not-installed"
    : installed.available === false
      ? "not-running"
      : "no-code-query";
  return { problem, startup: installed?.startup?.status };
};

/** Run once at startup. `selectedThreadCodeReader` runs again for every WebSocket session. */
export const warnUnusableThreadCodePlugin = Effect.gen(function* () {
  const selected = yield* selection;
  if (selected === undefined) return;
  const { problem, startup } = findCodeQuery(selected.pluginId, selected.runtime);
  if (problem === undefined || startup === "starting" || startup === "waiting") return;
  const target = selected.includeProject ? "drafts and saved threads" : "saved threads";
  yield* Effect.logWarning(
    `Code queries for ${target} will fail. ${describePluginFailure(selected.pluginId, problem)}`,
  );
});

export const selectedThreadCodeReader = Effect.gen(function* () {
  const selected = yield* selection;
  if (selected === undefined) return undefined;
  const { pluginId } = selected;

  const bind = (
    environmentId: EnvironmentId,
    principal: FeatureRuntime.FeaturePrincipal,
    isSessionCurrent?: Effect.Effect<boolean>,
  ): ThreadCodeReader => {
    const failed = (checkoutPath: string, failure: ProjectCodePluginFailure) =>
      new ThreadCodePluginFailed({ pluginId, checkoutPath, failure });
    const read = Effect.fn("CodeIntelligence.readThreadCode")(function* (
      input: Parameters<ThreadCodeReader>[0],
    ) {
      const fail = (failure: ProjectCodePluginFailure) => failed(input.checkoutPath, failure);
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
      yield* authorize;
      const found = findCodeQuery(pluginId, selected.runtime);
      if (found.problem !== undefined) return yield* fail(found.problem);
      const { runtime, tool } = found;
      const toFailure = (error: PluginOperationError): ProjectCodePluginFailure => {
        if (error.resultTooLarge) return "too-large";
        if (error.code === "deadline") return "timed-out";
        if (error.code === "invalid-scope") return "thread-unavailable";
        return tool.isCurrent() ? "plugin-error" : "not-running";
      };
      if (input.threadId === undefined) {
        // A draft has no thread or thread evidence. Only the registered project root is in scope.
        if (!selected.includeProject) return yield* fail("plugin-error");
        const result = yield* runtime
          .queryProjectRoot(
            tool,
            { type: "project", environmentId, projectId: input.projectId },
            principal,
            isSessionCurrent ?? Effect.succeed(true),
            "project",
            "engine",
            { projectCode: input.query },
          )
          .pipe(Effect.mapError(() => fail(tool.isCurrent() ? "plugin-error" : "not-running")));
        yield* authorize;
        if (!tool.isCurrent()) return yield* fail("not-running");
        if (!fitsPluginOperation(result)) return yield* fail("too-large");
        return result;
      }
      const result = yield* runtime
        .invokeTool(
          {
            name: tool.name,
            requestId: SecureRandom.uuidV4Unsafe(),
            environmentId,
            projectId: input.projectId,
            threadId: input.threadId,
            input: input.query,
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
          Effect.mapError((error) => fail(toFailure(error))),
        );
      yield* authorize;
      if (!tool.isCurrent()) return yield* fail("not-running");
      return result.value;
    });
    return (input) =>
      read(input).pipe(
        Effect.timeoutOrElse({
          duration: CODE_QUERY_DEADLINE_MS,
          orElse: () => Effect.fail(failed(input.checkoutPath, "timed-out")),
        }),
      );
  };
  return { bind, includeProject: selected.includeProject };
});
