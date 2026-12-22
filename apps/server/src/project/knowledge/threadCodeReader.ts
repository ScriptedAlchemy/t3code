import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  PluginOperationError,
  type ProjectCodeQuery,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as FeatureRuntime from "../../plugins/FeatureRuntime.ts";

export type ThreadCodeReader = (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly query: ProjectCodeQuery;
}) => Effect.Effect<unknown, PluginOperationError>;

export const selectedThreadCodeReader = Effect.gen(function* () {
  const pluginId = (yield* HostProcess.Environment).T3CODE_THREAD_CODE_PLUGIN?.trim();
  if (!pluginId) return undefined;

  const runtime = Option.getOrUndefined(yield* Effect.serviceOption(FeatureRuntime.FeatureRuntime));
  // Looked up per read: the plugin may finish starting after this reader is made.
  const findTool = () =>
    runtime?.tools.find(
      (entry) =>
        entry.pluginId === pluginId &&
        entry.declaration.localId === "code-query" &&
        entry.declaration.access === "read" &&
        entry.declaration.operationId === "code-query" &&
        entry.version === "1",
    );

  return (
    environmentId: EnvironmentId,
    principal: FeatureRuntime.FeaturePrincipal,
    isSessionCurrent?: Effect.Effect<boolean>,
  ): ThreadCodeReader =>
    Effect.fn("CodeIntelligence.readThreadCode")(function* (input) {
      const tool = findTool();
      const requestId = SecureRandom.uuidV4Unsafe();
      const unavailable = new PluginOperationError({
        requestId,
        code: "unavailable",
        retryable: false,
      });
      if (
        !runtime ||
        !tool ||
        !principal.scopes.includes(AuthFilesystemReadScope) ||
        !principal.scopes.includes(AuthOrchestrationReadScope) ||
        (isSessionCurrent && !(yield* isSessionCurrent))
      )
        return yield* unavailable;
      const result = yield* runtime.invokeTool(
        {
          name: tool.name,
          requestId,
          environmentId,
          projectId: input.projectId,
          threadId: input.threadId,
          input: input.query,
        },
        principal,
      );
      if ((isSessionCurrent && !(yield* isSessionCurrent)) || !tool.isCurrent())
        return yield* unavailable;
      return result.value;
    });
});
