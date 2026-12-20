import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  type EnvironmentId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PluginCommandError,
  PluginCommandInput,
  PluginCommandResult,
  PluginOperationError,
  PluginOperationResult,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as DomainCommit from "../../../plugins/DomainCommit.ts";
import type { FeatureToolBinding, ToolDispatch } from "../../../plugins/FeatureToolDispatch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { bindPeerReads, peerOperation } from "./peerReads.ts";

const orchestrationRequired = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "Feature tools require orchestration access.",
});

const requireFeatureCaller = Effect.fn("FeatureMcpTool.requireCaller")(function* () {
  const invocation = yield* McpInvocationContext.requireMcpCapability("orchestration").pipe(
    Effect.mapError(() => orchestrationRequired),
  );
  const sessionId = invocation.client?.sessionId ?? invocation.thread?.providerSessionId;
  if (!sessionId || (invocation.isSessionCurrent && !(yield* invocation.isSessionCurrent)))
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Feature tools require an authenticated MCP caller.",
    });
  return { invocation, sessionId };
});

const linkedThreadRequired = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "Specify the threadId in the linked environment when calling a feature tool there.",
});

const featureUnavailableToLink = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This feature tool is unavailable to linked environments.",
});

/** Media results such as preview observations have no MCP form here; such tools are not served. */
export const servedBindings = (dispatch: Pick<ToolDispatch, "tools">) =>
  dispatch.tools.filter(
    (binding) =>
      binding.declaration.access !== "read" || binding.declaration.resultMedia === undefined,
  );

/**
 * Serves each declared feature tool as a T3 MCP tool. Reads opted into linked environments also
 * take `environmentId`, and a local read receives one hop of linked reads for its calling turn.
 */
export const make = (
  dispatch: ToolDispatch,
  commits: DomainCommit.DomainCommit["Service"] | undefined,
) => {
  const bindings: ReadonlyArray<FeatureToolBinding> = servedBindings(dispatch);
  const operations = bindings.map(peerOperation);
  const tools = bindings.map((binding, index) => {
    const operation = operations[index];
    const linkedEnvironments = operation !== undefined;
    return Tool.make(binding.name, {
      description: binding.declaration.description,
      parameters:
        binding.declaration.access === "command"
          ? Schema.Struct({
              threadId: Schema.optionalKey(ThreadId),
              input: Schema.toEncoded(binding.input),
              commandId: CommandId.annotate({
                description:
                  "Choose a unique ID for this mutation. Reuse the same ID and input when retrying; use a new ID for a new mutation.",
              }),
              expectedRevision: PluginCommandInput.fields.expectedRevision,
            })
          : linkedEnvironments
            ? Schema.Struct({
                projectId: Schema.optionalKey(ProjectId),
                environmentId: OrchestratorMcpEnvironmentTarget,
                peerOperation: Schema.optionalKey(
                  Schema.Literal(operation).annotate({
                    description: "Set by T3 when a linked environment forwards this read. Omit.",
                  }),
                ),
                threadId: Schema.optionalKey(
                  ThreadId.annotate({
                    description:
                      "Required with a linked environment. Use that environment's thread ID.",
                  }),
                ),
                input: Schema.toEncoded(binding.input),
              })
            : Schema.Struct({
                projectId: Schema.optionalKey(ProjectId),
                threadId: Schema.optionalKey(ThreadId),
                input: Schema.toEncoded(binding.input),
              }),
      success:
        binding.declaration.access === "command"
          ? Schema.Struct({
              ...PluginCommandResult.fields,
              value: Schema.toEncoded(binding.output),
            })
          : Schema.Struct({
              requestId: PluginOperationResult.fields.requestId,
              value: Schema.toEncoded(binding.output),
            }),
      failure: Schema.Union([PluginOperationError, PluginCommandError, OrchestratorMcpFailure]),
      failureMode: "return",
      dependencies: [
        McpInvocationContext.McpInvocationContext,
        ThreadManagement.ThreadManagementService,
        SecureRandom.SecureRandom,
      ],
    })
      .annotate(Tool.Title, binding.declaration.title)
      .annotate(Tool.Readonly, binding.declaration.access === "read")
      .annotate(Tool.Destructive, binding.declaration.access === "command")
      .annotate(Tool.Idempotent, true)
      .annotate(
        Tool.OpenWorld,
        binding.declaration.access === "command" && binding.declaration.effects === "host",
      )
      .annotate(PeerForwarding.RetainEnvironmentTarget, linkedEnvironments)
      .annotate(
        McpSchema.EnabledWhen,
        () =>
          binding.isCurrent() &&
          (!McpInvocationContext.linkedCallersOnly() ||
            (linkedEnvironments && McpInvocationContext.hiddenWhileLinksOff())),
      );
  });
  const peerTargets = bindings.flatMap((binding, index) => {
    const operation = operations[index];
    return operation === undefined ? [] : [{ binding, tool: tools[index]!, operation }];
  });
  const toolkit = Toolkit.make(...tools);
  const handlers: McpToolAccess.Handlers<typeof toolkit.tools> = Object.fromEntries(
    tools.map((tool, index) => {
      const binding = bindings[index]!;
      const operation = operations[index];
      const invoke = Effect.fn("FeatureMcpTool.invoke")(function* (input: {
        readonly threadId?: ThreadId;
        readonly environmentId?: EnvironmentId;
        readonly projectId?: ProjectId;
        readonly peerOperation?: string;
        readonly input: unknown;
        readonly commandId?: CommandId;
        readonly expectedRevision?: number;
      }) {
        const { invocation, sessionId } = yield* requireFeatureCaller();
        const linked = invocation.client?.linked === true;
        // Only a linked environment's forwarded read names the agreed operation, and it must.
        if (input.peerOperation !== undefined && !linked) return yield* featureUnavailableToLink;
        if (linked) {
          if (input.environmentId !== invocation.environmentId)
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "A linked caller cannot forward a feature tool to a further environment.",
            });
          if (operation === undefined || input.peerOperation !== operation)
            return yield* featureUnavailableToLink;
          if (invocation.linkedEnvironments === false)
            return yield* PeerForwarding.linkedEnvironmentsOff;
          if (input.threadId === undefined) return yield* linkedThreadRequired;
        }
        if (input.environmentId !== undefined && input.environmentId !== invocation.environmentId) {
          if (input.threadId === undefined) return yield* linkedThreadRequired;
          if (operation === undefined || !invocation.thread) return yield* featureUnavailableToLink;
          const bound = yield* bindPeerReads(binding, invocation.thread.threadId, peerTargets);
          if (!bound) return yield* featureUnavailableToLink;
          return yield* bound
            .forward(
              {
                environmentId: input.environmentId,
                threadId: input.threadId,
                toolId: binding.declaration.localId,
                input: input.input,
              },
              input.projectId,
            )
            .pipe(
              Effect.mapError(() => featureUnavailableToLink),
              Effect.ensuring(bound.close),
            );
        }
        const threadId = input.threadId ?? invocation.thread?.threadId;
        if (threadId === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Specify threadId when calling a feature tool outside a T3 thread.",
          });
        const random = yield* SecureRandom.SecureRandom;
        if (binding.declaration.access === "command") {
          if (input.commandId === undefined)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A feature command tool requires a commandId for safe retries.",
            });
          const requestId = yield* random.uuidV4();
          if (commits === undefined)
            return yield* new PluginCommandError({
              requestId,
              commandId: input.commandId,
              code: "unavailable",
              retryable: false,
            });
          return yield* dispatch
            .invokeCommandTool(
              {
                name: tool.name,
                environmentId: invocation.environmentId,
                threadId,
                requestId,
                commandId: input.commandId,
                input: input.input,
                ...(input.expectedRevision === undefined
                  ? {}
                  : { expectedRevision: input.expectedRevision }),
              },
              { sessionId, scopes: [AuthOrchestrationOperateScope] },
            )
            .pipe(Effect.provideService(DomainCommit.DomainCommit, commits));
        }
        const bound = linked ? undefined : yield* bindPeerReads(binding, threadId, peerTargets);
        const peer = linked ? ({ mode: "incoming" } as const) : bound?.peer;
        const fileAccess =
          !linked &&
          invocation.capabilities.has("project-code") &&
          (invocation.thread === undefined || invocation.thread.threadId === threadId);
        const read = dispatch.invokeTool(
          {
            ...(peer && { peer }),
            ...(input.projectId !== undefined && { projectId: input.projectId }),
            name: tool.name,
            environmentId: invocation.environmentId,
            threadId,
            requestId: yield* random.uuidV4(),
            input: input.input,
          },
          {
            sessionId,
            scopes: fileAccess
              ? [AuthOrchestrationReadScope, AuthFilesystemReadScope]
              : [AuthOrchestrationReadScope],
          },
        );
        const result = yield* Effect.result(
          bound === undefined ? read : read.pipe(Effect.ensuring(bound.close)),
        );
        if (
          !binding.isCurrent() ||
          (invocation.isSessionCurrent && !(yield* invocation.isSessionCurrent))
        )
          return yield* featureUnavailableToLink;
        return yield* Effect.fromResult(result);
      });
      return [
        tool.name,
        binding.declaration.access === "read"
          ? McpToolAccess.reads(invoke, operation === undefined ? undefined : invoke)
          : binding.declaration.effects === "data"
            ? McpToolAccess.writesThreads((input) => [input.threadId], invoke)
            : McpToolAccess.writesOwnerWork(
                "run feature commands with host effects",
                invoke,
                (input) => [input.threadId],
              ),
      ];
    }),
  );
  return { toolkit, handlers: McpToolAccess.toLayer(toolkit, handlers) };
};
