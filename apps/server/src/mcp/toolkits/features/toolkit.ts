import {
  AuthOrchestrationReadScope,
  OrchestratorMcpFailure,
  PluginOperationError,
  PluginOperationResult,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as FeatureRuntime from "../../../plugins/FeatureRuntime.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";

export const make = (bindings: ReadonlyArray<FeatureRuntime.FeatureToolBinding>) => {
  const imageResult = Schema.Struct({
    requestId: PluginOperationResult.fields.requestId,
    value: Schema.Unknown,
    image: Schema.Struct({
      bytes: Schema.Uint8ArrayFromBase64,
      mimeType: Schema.Literals(["image/png", "image/jpeg"]),
    }),
  });
  const readImageResult = Schema.decodeUnknownSync(Schema.toType(imageResult));
  const content = Object.fromEntries(
    bindings
      .filter((binding) => binding.declaration.resultMedia === "preview-observation")
      .map(({ name }) => [
        name,
        (result: unknown): McpSchema.CallToolResult["content"] => {
          const { image, ...metadata } = readImageResult(result);
          return [
            { type: "text", text: JSON.stringify(metadata) },
            { type: "image", data: image.bytes, mimeType: image.mimeType },
          ];
        },
      ]),
  );
  const tools = bindings.map((binding) =>
    Tool.make(binding.name, {
      description: binding.declaration.description,
      parameters: Schema.Struct({
        threadId: Schema.optionalKey(ThreadId),
        input: Schema.toEncoded(binding.input),
      }),
      success:
        binding.declaration.resultMedia === "preview-observation"
          ? imageResult
          : Schema.Struct({
              requestId: PluginOperationResult.fields.requestId,
              value: Schema.toEncoded(binding.output),
            }),
      failure: Schema.Union([PluginOperationError, OrchestratorMcpFailure]),
      failureMode: "return",
      dependencies: [
        McpInvocationContext.McpInvocationContext,
        FeatureRuntime.FeatureRuntime,
        SecureRandom.SecureRandom,
      ],
    })
      .annotate(Tool.Title, binding.declaration.title)
      .annotate(Tool.Readonly, true)
      .annotate(Tool.Destructive, false)
      .annotate(Tool.Idempotent, true)
      .annotate(Tool.OpenWorld, false)
      .annotate(McpSchema.EnabledWhen, binding.isCurrent),
  );
  const toolkit = Toolkit.make(...tools);
  const handlers: McpToolAccess.Handlers<typeof toolkit.tools> = Object.fromEntries(
    tools.map((tool) => [
      tool.name,
      McpToolAccess.reads(
        Effect.fn("FeatureMcpTool.invoke")(function* (input: typeof tool.parametersSchema.Type) {
          const invocation = yield* McpInvocationContext.requireMcpCapability("orchestration").pipe(
            Effect.mapError(
              () =>
                // oxlint-disable-next-line t3code/require-error-cause -- Only the capability denial crosses the MCP boundary.
                new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message: "Feature tools require orchestration access.",
                }),
            ),
          );
          const principal = invocation.client?.sessionId ?? invocation.thread?.providerSessionId;
          if (principal === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Feature tools require an authenticated MCP caller.",
            });
          }
          const threadId = input.threadId ?? invocation.thread?.threadId;
          if (threadId === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Specify threadId when calling a feature tool outside a T3 thread.",
            });
          }
          const random = yield* SecureRandom.SecureRandom;
          const runtime = yield* FeatureRuntime.FeatureRuntime;
          return yield* runtime.invokeTool(
            {
              name: tool.name,
              environmentId: invocation.environmentId,
              threadId,
              requestId: yield* random.uuidV4(),
              input: input.input,
            },
            { sessionId: principal, scopes: [AuthOrchestrationReadScope] },
          );
        }),
      ),
    ]),
  );
  return { toolkit, handlers: McpToolAccess.toLayer(toolkit, handlers), content };
};
