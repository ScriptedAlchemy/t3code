import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type ProjectCodeQueryInput,
  ProjectCodeQueryResult,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as FeatureRuntime from "../plugins/FeatureRuntime.ts";

export class ProjectCodeUnavailable extends Schema.TaggedError<ProjectCodeUnavailable>()(
  "ProjectCodeUnavailable",
  {},
) {
  override get message(): string {
    return "Project code queries need the TraceDecay plugin installed and selected on this server.";
  }
}

export class ProjectCodeThreadRequired extends Schema.TaggedError<ProjectCodeThreadRequired>()(
  "ProjectCodeThreadRequired",
  {},
) {
  override get message(): string {
    return "Project code queries read a thread's checkout, so they need a thread in the project.";
  }
}

export class ProjectCodeThreadMismatch extends Schema.TaggedError<ProjectCodeThreadMismatch>()(
  "ProjectCodeThreadMismatch",
  { projectId: ProjectId, threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Thread ${this.threadId} is not an active thread of project ${this.projectId}.`;
  }
}

export class ProjectCodeQueryFailed extends Schema.TaggedError<ProjectCodeQueryFailed>()(
  "ProjectCodeQueryFailed",
  {
    reason: Schema.Literals(["plugin-failed", "invalid-query", "invalid-result"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `The TraceDecay code query failed (${this.reason}).`;
  }
}

const decodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult);

/** The TraceDecay release's thread-scoped code reader, while it is the current generation. */
const codeBinding = (tools: ReadonlyArray<FeatureRuntime.FeatureToolBinding>) =>
  tools.find(
    ({ pluginId, declaration, version, isCurrent }) =>
      pluginId === "tracedecay/workspace" &&
      declaration.access === "read" &&
      declaration.localId === "code-query" &&
      declaration.operationId === "code-query" &&
      version === "1" &&
      isCurrent(),
  );

const requiredScopes = [AuthFilesystemReadScope, AuthOrchestrationReadScope] as const;

/** Whether a caller holding `scopes` can query project code on this server. */
export const isAvailable = (
  tools: ReadonlyArray<FeatureRuntime.FeatureToolBinding>,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) => requiredScopes.every((scope) => scopes.includes(scope)) && codeBinding(tools) !== undefined;

/**
 * Routes a code query to the selected TraceDecay plugin, which reads the checkout of the named
 * thread, or of the calling agent's thread when the query names none.
 */
export const query = Effect.fn("ProjectCode.query")(function* (
  input: ProjectCodeQueryInput,
  caller: {
    readonly environmentId: EnvironmentId;
    readonly sessionId: string;
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly threadId?: ThreadId;
  },
) {
  const runtime = yield* FeatureRuntime.FeatureRuntime;
  const binding = codeBinding(runtime.tools);
  if (!binding) return yield* new ProjectCodeUnavailable();
  const threadId = input.threadId ?? caller.threadId;
  if (threadId === undefined) return yield* new ProjectCodeThreadRequired();
  const random = yield* SecureRandom.SecureRandom;
  const result = yield* runtime
    .invokeTool(
      {
        name: binding.name,
        environmentId: caller.environmentId,
        projectId: input.projectId,
        threadId,
        requestId: yield* random.uuidV4(),
        input: input.query,
      },
      { sessionId: caller.sessionId, scopes: caller.scopes },
    )
    .pipe(
      Effect.catchTags({
        PluginOperationError: (cause) => {
          switch (cause.code) {
            case "invalid-scope":
              return Effect.fail(
                new ProjectCodeThreadMismatch({ projectId: input.projectId, threadId, cause }),
              );
            case "invalid-input":
              return Effect.fail(new ProjectCodeQueryFailed({ reason: "invalid-query", cause }));
            case "incompatible":
              return Effect.fail(new ProjectCodeUnavailable());
            default:
              return Effect.fail(new ProjectCodeQueryFailed({ reason: "plugin-failed", cause }));
          }
        },
      }),
    );
  const value = yield* decodeResult(result.value).pipe(
    Effect.catchTags({
      SchemaError: (cause) =>
        Effect.fail(new ProjectCodeQueryFailed({ reason: "invalid-result", cause })),
    }),
  );
  if (!binding.isCurrent()) return yield* new ProjectCodeUnavailable();
  if (value.operation !== input.query.operation)
    return yield* new ProjectCodeQueryFailed({ reason: "invalid-result" });
  return value;
});
