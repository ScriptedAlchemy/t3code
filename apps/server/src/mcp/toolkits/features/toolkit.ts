import {
  AuthNativeInputScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PluginCommandError,
  PluginCommandInput,
  PluginCommandResult,
  PluginOperationError,
  PluginOperationResult,
  PluginPreviewClickInput,
  PluginPreviewError,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { FeaturePreviewGeometry } from "@t3tools/plugin-api/feature-preview";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as FeatureRuntime from "../../../plugins/FeatureRuntime.ts";
import * as FeaturePreviews from "../../../plugins/FeaturePreviews.ts";
import * as DomainCommit from "../../../plugins/DomainCommit.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertNotLinked, callerLinkOrigin } from "../../linkOrigin.ts";
import { assertFullAccess, assertLiveCaller, readCaller } from "../../threadAccess.ts";
import { bindPeerReads, peerOperation } from "./peerReads.ts";

const requireFeatureCaller = Effect.fn("FeatureMcpTool.requireCaller")(function* () {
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
  const sessionId = invocation.client?.sessionId ?? invocation.thread?.providerSessionId;
  if (sessionId === undefined)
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

const checkRemote = Effect.fn("FeatureMcpTool.checkRemote")(function* (input: {
  readonly threadId?: ThreadId;
}) {
  yield* requireFeatureCaller();
  if (input.threadId === undefined) return yield* linkedThreadRequired;
  const caller = yield* readCaller();
  if (callerLinkOrigin(caller) !== undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "A linked caller cannot forward a feature tool to a further environment.",
    });
  yield* assertLiveCaller(caller);
});

const featureUnavailableToLink = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This feature tool is unavailable to linked environments.",
});

export const make = (bindings: ReadonlyArray<FeatureRuntime.FeatureToolBinding>) => {
  const previewBindings = bindings.filter(
    (binding) =>
      binding.declaration.access === "read" &&
      binding.declaration.resultMedia === "preview-observation",
  );
  const previewClickInput = Schema.Struct({
    sessionId: PluginPreviewClickInput.fields.sessionId,
    incarnation: PluginPreviewClickInput.fields.incarnation,
    mediaId: PluginPreviewClickInput.fields.mediaId,
    threadId: Schema.optionalKey(ThreadId),
    x: PluginPreviewClickInput.fields.x,
    y: PluginPreviewClickInput.fields.y,
  });
  const previewClick = Tool.make("t3_feature_preview_click", {
    description:
      "Click a native feature preview once using the sessionId, incarnation and mediaId from its fresh agent observation. x and y are window-local logical points, not screenshot pixels; use the observation's geometry. Requires full-access/default permission. Viewer refreshes do not authorize input. After success or an input-uncertain result, observe again before another action; never retry the same frame.",
    parameters: previewClickInput,
    success: Schema.Struct({}),
    failure: Schema.Union([PluginPreviewError, OrchestratorMcpFailure]),
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true)
    .annotate(
      McpSchema.EnabledWhen,
      () =>
        !McpInvocationContext.linkedCallersOnly() &&
        previewBindings.some((binding) => binding.isCurrent()),
    );
  const imageResult = Schema.Struct({
    requestId: PluginOperationResult.fields.requestId,
    value: Schema.Unknown,
    image: Schema.Struct({
      bytes: Schema.Uint8ArrayFromBase64,
      mimeType: Schema.Literals(["image/png", "image/jpeg"]),
      geometry: Schema.optionalKey(FeaturePreviewGeometry),
    }),
  });
  const readImageResult = Schema.decodeUnknownSync(Schema.toType(imageResult));
  const content = Object.fromEntries(
    previewBindings.map(({ name }) => [
      name,
      (result: unknown): McpSchema.CallToolResult["content"] => {
        const { image, ...metadata } = readImageResult(result);
        return [
          {
            type: "text",
            text: JSON.stringify({
              ...metadata,
              ...(image.geometry === undefined ? {} : { geometry: image.geometry }),
            }),
          },
          { type: "image", data: image.bytes, mimeType: image.mimeType },
        ];
      },
    ]),
  );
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
                peerOperation: Schema.optionalKey(Schema.Literal(operation)),
                threadId: Schema.optionalKey(
                  ThreadId.annotate({
                    description:
                      "Required with a linked environment. Use that environment's thread ID.",
                  }),
                ),
                input: Schema.toEncoded(binding.input),
              }).check(
                Schema.makeFilter(
                  ({ environmentId, peerOperation }) =>
                    peerOperation === undefined ||
                    environmentId !== undefined ||
                    "A forwarded feature read requires an environmentId.",
                ),
              )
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
          : binding.declaration.resultMedia === "preview-observation"
            ? imageResult
            : Schema.Struct({
                requestId: PluginOperationResult.fields.requestId,
                value: Schema.toEncoded(binding.output),
              }),
      failure: Schema.Union([PluginOperationError, PluginCommandError, OrchestratorMcpFailure]),
      failureMode: "return",
      dependencies: [
        McpInvocationContext.McpInvocationContext,
        FeatureRuntime.FeatureRuntime,
        SecureRandom.SecureRandom,
        ...(binding.declaration.access === "command"
          ? [DomainCommit.DomainCommit, ThreadManagement.ThreadManagementService]
          : linkedEnvironments
            ? [ThreadManagement.ThreadManagementService]
            : []),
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
      .annotate(McpToolAccess.ForwardedPeerOperation, operation)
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
  const toolkit = Toolkit.make(...tools, ...(previewBindings.length === 0 ? [] : [previewClick]));
  const handlers: McpToolAccess.Handlers<typeof toolkit.tools> = Object.fromEntries([
    ...tools.map((tool, index) => {
      const binding = bindings[index]!;
      const invoke = Effect.fn("FeatureMcpTool.invoke")(function* (input: {
        readonly threadId?: ThreadId;
        readonly projectId?: ProjectId;
        readonly peerOperation?: string;
        readonly input: unknown;
        readonly commandId?: CommandId;
        readonly expectedRevision?: number;
      }) {
        const { invocation, sessionId } = yield* requireFeatureCaller();
        if (input.peerOperation !== undefined && invocation.client?.linked !== true)
          return yield* featureUnavailableToLink;
        if (invocation.client?.linked === true) {
          if (binding.declaration.linkedEnvironments !== true)
            return yield* featureUnavailableToLink;
          if (input.peerOperation !== operations[index]) return yield* featureUnavailableToLink;
          if (invocation.linkedEnvironments === false)
            return yield* PeerForwarding.linkedEnvironmentsOff;
          if (input.threadId === undefined) return yield* linkedThreadRequired;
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
        if (binding.declaration.access === "command") {
          if (input.commandId === undefined)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A feature command tool requires a commandId for safe retries.",
            });
          return yield* runtime.invokeCommandTool(
            {
              name: tool.name,
              environmentId: invocation.environmentId,
              threadId,
              requestId: yield* random.uuidV4(),
              commandId: input.commandId,
              input: input.input,
              ...(input.expectedRevision === undefined
                ? {}
                : { expectedRevision: input.expectedRevision }),
            },
            { sessionId, scopes: [AuthOrchestrationOperateScope] },
          );
        }
        const peer =
          input.peerOperation === undefined
            ? yield* bindPeerReads(binding, threadId, peerTargets)
            : { mode: "incoming" as const };
        if (peer && (!binding.isCurrent() || !runtime.tools.includes(binding)))
          return yield* featureUnavailableToLink;
        const read = runtime.invokeTool(
          {
            ...(peer && { peer }),
            ...(input.projectId !== undefined && { projectId: input.projectId }),
            name: tool.name,
            environmentId: invocation.environmentId,
            threadId,
            requestId: yield* random.uuidV4(),
            input: input.input,
          },
          { sessionId, scopes: [AuthOrchestrationReadScope] },
        );
        const prepareCheckoutRead = invocation.featureRead?.prepare;
        const checkoutRead =
          invocation.client === undefined &&
          invocation.thread?.threadId === threadId &&
          prepareCheckoutRead !== undefined
            ? yield* prepareCheckoutRead
            : undefined;
        return yield* checkoutRead === undefined
          ? read
          : read.pipe(
              Effect.provideService(McpInvocationContext.FeatureCheckoutRead, checkoutRead),
            );
      });
      return [
        tool.name,
        binding.declaration.access === "read"
          ? McpToolAccess.reads(
              invoke,
              binding.declaration.linkedEnvironments === true ? { checkRemote } : undefined,
            )
          : binding.declaration.effects === "data"
            ? McpToolAccess.writesThreads((input) => [input.threadId], invoke)
            : McpToolAccess.writesOwnerWork(
                "run feature commands with host effects",
                invoke,
                (input) => [input.threadId],
              ),
      ];
    }),
    ...(previewBindings.length === 0
      ? []
      : [
          [
            previewClick.name,
            McpToolAccess.writesWithCapability(
              Effect.fn("FeatureMcpTool.clickPreview")(function* (
                input: typeof previewClickInput.Type,
              ) {
                const invocation = yield* McpInvocationContext.McpInvocationContext;
                if (invocation.client?.linked === true) return yield* featureUnavailableToLink;
                const threadId = input.threadId ?? invocation.thread?.threadId;
                if (threadId === undefined)
                  return yield* new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message:
                      "Specify threadId when clicking a feature preview outside a T3 thread.",
                  });
                const previews = yield* Effect.serviceOption(FeaturePreviews.FeaturePreviews);
                if (Option.isNone(previews))
                  return yield* new PluginPreviewError({ code: "unavailable" });
                const context = yield* Effect.context<
                  | McpInvocationContext.McpInvocationContext
                  | ThreadManagement.ThreadManagementService
                >();
                const authorizeInput = Effect.gen(function* () {
                  const caller = yield* readCaller();
                  yield* assertLiveCaller(caller);
                  yield* assertNotLinked(caller, "send native preview input");
                  yield* assertFullAccess(
                    caller,
                    "Native preview input requires full-access/default permission.",
                  );
                  if (
                    caller.scope.runtimeModeCeiling !== undefined &&
                    caller.scope.runtimeModeCeiling !== "full-access"
                  )
                    return yield* new PluginPreviewError({ code: "forbidden" });
                }).pipe(
                  Effect.provide(context),
                  Effect.tapError((error) =>
                    Effect.logDebug("Native preview input denied", {
                      errorType: error instanceof Error ? error.name : typeof error,
                    }),
                  ),
                  Effect.mapError(() => new PluginPreviewError({ code: "forbidden" })),
                );
                yield* previews.value.click(
                  { ...input, environmentId: invocation.environmentId, threadId },
                  { scopes: [AuthNativeInputScope], authorizeInput },
                );
                return {};
              }),
            ),
          ],
        ]),
  ]);
  return { toolkit, handlers: McpToolAccess.toLayer(toolkit, handlers), content };
};
