import {
  AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  fitsPluginOperation,
  PLUGIN_OPERATION_MAX_BYTES,
  type PluginOperationError,
} from "@t3tools/contracts/plugins";
import {
  ProjectCodeFailureDetail,
  ProjectCodePluginFailure,
  type ProjectCodeQuery,
} from "@t3tools/contracts/projectCode";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as IntelligencePlugins from "../../plugins/IntelligencePlugins.ts";
import * as FeatureRuntime from "../../plugins/FeatureRuntime.ts";

// PR Lens stops waiting for a code query after 30 seconds.
// Ending well before that lets it show why the query failed, even on a slow connection.
const CODE_QUERY_DEADLINE_MS = 18_000;

const TRACEDECAY_PLUGIN = "tracedecay/workspace";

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

export const installCodePlugin = (pluginId = TRACEDECAY_PLUGIN) =>
  `Code queries need the '${pluginId}' plugin. Install it on this server, turn on Code search in drafts and threads for it in Settings → Plugins, then restart the server. Until then, search the files directly.`;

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
      return installCodePlugin(pluginId);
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

export type ThreadCodeReader = (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId | undefined;
  readonly checkoutPath: string;
  readonly query: ProjectCodeQuery;
}) => Effect.Effect<unknown, ThreadCodePluginFailed | ThreadCodePermissionDenied>;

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
  ): ThreadCodeReader => {
    const failed = (
      checkoutPath: string,
      failure: ProjectCodePluginFailure,
      detail?: ProjectCodeFailureDetail,
    ) =>
      new ThreadCodePluginFailed({
        pluginId: pluginId ?? TRACEDECAY_PLUGIN,
        checkoutPath,
        failure,
        ...(detail && { detail }),
      });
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
      const found = findCodeQuery(pluginId, features);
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
        const unavailable = decodeUnavailable(result);
        if (Option.isSome(unavailable)) return yield* workerFailure(result);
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
          Effect.mapError((error) =>
            error.code === "plugin-error" && toFailure(error) === "plugin-error"
              ? workerFailure(error.pluginError)
              : fail(toFailure(error)),
          ),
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
  return { pluginId, bind };
});
