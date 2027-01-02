import {
  AuthFilesystemReadScope,
  AuthNativeInputScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { CommandId, type EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { PluginPreviewClickInput, PluginPreviewError } from "@t3tools/contracts/pluginPreview";
import type { PluginCommandConfirmation } from "@t3tools/contracts/pluginScreens";
import {
  PluginCommandError,
  PluginCommandInput,
  PluginCommandResult,
  PluginOperationError,
  PluginOperationResult,
} from "@t3tools/contracts/plugins";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { FeaturePreviewGeometry } from "@t3tools/plugin-api/feature-preview";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as DomainCommit from "../../../plugins/DomainCommit.ts";
import type * as FeaturePreviews from "../../../plugins/FeaturePreviews.ts";
import type { FeatureToolBinding, ToolDispatch } from "../../../plugins/FeatureToolDispatch.ts";
import { isPluginDataTool } from "../../../plugins/PluginDataTools.ts";
import { servesRequest } from "../../../plugins/nativeInputRequestDecisions.ts";
import type * as NativeInputAccess from "../../../plugins/NativeInputAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import {
  assertFullAccess,
  assertLiveCaller,
  isLiveCallerShell,
  readCaller,
} from "../../threadAccess.ts";
import { linkedReadRefusal, type LinkedReadRefusal } from "./peerReadRules.ts";
import { bindPeerReads, peerOperation } from "./peerReads.ts";

const orchestrationRequired = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "Feature tools require orchestration access.",
});

const callerRequired = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "Feature tools require an authenticated MCP caller.",
});

const requireFeatureCaller = Effect.fn("FeatureMcpTool.requireCaller")(function* () {
  const invocation = yield* McpInvocationContext.requireMcpCapability("orchestration").pipe(
    Effect.mapError(() => orchestrationRequired),
  );
  const sessionId = invocation.client?.sessionId ?? invocation.thread?.providerSessionId;
  if (!sessionId || (invocation.isSessionCurrent && !(yield* invocation.isSessionCurrent)))
    return yield* callerRequired;
  return { invocation, sessionId };
});

const linkedThreadRequired = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "Specify the threadId in the linked environment when calling a feature tool there.",
});

const nativeInputAccessOff = (title: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `${title} access is off on this Mac. Tell the user they can turn it on in Settings > Plugins > ${title}. Do not switch backends.`,
  });

// A plugin that declares steers is told the truth about them. Every other plugin reads the strict rule.
const nativeInputRequestRequired = ({
  title,
  continues,
}: NonNullable<FeatureToolBinding["nativeInput"]>) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: continues?.includes("steer")
      ? `${title} needs a message from the user in the current run. Ask the user to send one from web or mobile in this thread. They can send it while this run is working. After a Stop or a change of ${title} access, only the user's next message allows ${title} again.`
      : `${title} requires a new user turn. Ask the user to wait for the current run to finish, then send a new message from web or mobile in this thread. Steering or restarting the current run cannot restore access.`,
  });

const featureUnavailableToLink = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This feature tool is unavailable to linked environments.",
});

const linkedReadFailures: Record<LinkedReadRefusal, OrchestratorMcpFailure> = {
  "further-hop": new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "A linked caller cannot forward a feature tool to a further environment.",
  }),
  "other-operation": featureUnavailableToLink,
  "links-off": PeerForwarding.linkedEnvironmentsOff,
  "thread-required": linkedThreadRequired,
};

const previewClickInput = Schema.Struct({
  sessionId: PluginPreviewClickInput.fields.sessionId,
  incarnation: PluginPreviewClickInput.fields.incarnation,
  mediaId: PluginPreviewClickInput.fields.mediaId,
  threadId: Schema.optionalKey(ThreadId),
  x: PluginPreviewClickInput.fields.x,
  y: PluginPreviewClickInput.fields.y,
});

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

/** The model sees the captured frame as image content, beside its metadata and geometry. */
const imageContent = (result: unknown): McpSchema.CallToolResult["content"] => {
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
};

const isPreviewObservation = (binding: FeatureToolBinding) =>
  binding.declaration.access === "read" &&
  binding.declaration.resultMedia === "preview-observation";

/** Preview observations are served only while this host owns preview sessions. */
export const servedBindings = (
  dispatch: Pick<ToolDispatch, "tools">,
  previews: FeaturePreviews.FeaturePreviews["Service"] | undefined,
) => dispatch.tools.filter((binding) => previews !== undefined || !isPreviewObservation(binding));

const toolProjectId = Schema.optionalKey(
  ProjectId.annotate({
    description:
      "Defaults to the calling thread's project, the only one a thread can use. Required outside a T3 thread.",
  }),
);

const retryCommandId = CommandId.annotate({
  description:
    "Choose a unique ID for this mutation. Reuse the same ID and input when retrying, even after a restart; use a new ID for a new mutation.",
});

/**
 * The server refuses the command without `confirmed`. T3 cannot tell whether the user agreed, so the
 * agent is asked to, beside the approval its own client gives a destructive tool.
 */
const confirmedField = ({ title, message }: PluginCommandConfirmation) => ({
  confirmed: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description: `Required. Set it only after the user agreed to this exact change: ${title}${message === undefined ? "" : ` ${message}`}`,
    }),
  ),
});
// The key is optional either way, so a command that asks for nothing can leave it out.
const confirmation = ({ confirm }: FeatureToolBinding) =>
  confirm === undefined ? ({} as ReturnType<typeof confirmedField>) : confirmedField(confirm);

const forwardedOperation = (operation: string) =>
  Schema.optionalKey(
    Schema.Literal(operation).annotate({
      description: "Set by T3 when a linked environment forwards this read. Omit.",
    }),
  );

export const describeFeatureTools = (
  bindings: ReadonlyArray<FeatureToolBinding>,
  /** Every plugin's tools, read live: they share one click tool. */
  served: () => ReadonlyArray<FeatureToolBinding> = () => bindings,
) => {
  const previewBindings = bindings.filter(isPreviewObservation);
  const operations = bindings.map(peerOperation);
  const tools = bindings.map((binding, index) => {
    const operation = operations[index];
    const linkedEnvironments = operation !== undefined;
    // Clients ask before a destructive tool. Agents manage a plugin's own data without asking.
    return Tool.make(binding.name, {
      description: `[${binding.pluginId}] ${binding.declaration.description}`,
      parameters:
        binding.scope === "project"
          ? binding.declaration.access === "command"
            ? Schema.Struct({
                projectId: toolProjectId,
                input: Schema.toEncoded(binding.input),
                commandId: retryCommandId,
                ...confirmation(binding),
              })
            : Schema.Struct({ projectId: toolProjectId, input: Schema.toEncoded(binding.input) })
          : binding.declaration.access === "command"
            ? binding.scope === "environment"
              ? Schema.Struct({
                  input: Schema.toEncoded(binding.input),
                  commandId: retryCommandId,
                  ...confirmation(binding),
                })
              : Schema.Struct({
                  threadId: Schema.optionalKey(ThreadId),
                  input: Schema.toEncoded(binding.input),
                  commandId: retryCommandId,
                  ...confirmation(binding),
                  expectedRevision: PluginCommandInput.fields.expectedRevision,
                })
            : linkedEnvironments && binding.scope === "environment"
              ? Schema.Struct({
                  environmentId: OrchestratorMcpEnvironmentTarget,
                  peerOperation: forwardedOperation(operation),
                  input: Schema.toEncoded(binding.input),
                })
              : linkedEnvironments
                ? Schema.Struct({
                    projectId: Schema.optionalKey(ProjectId),
                    environmentId: OrchestratorMcpEnvironmentTarget,
                    peerOperation: forwardedOperation(operation),
                    threadId: Schema.optionalKey(
                      ThreadId.annotate({
                        description:
                          "Required with a linked environment. Use that environment's thread ID.",
                      }),
                    ),
                    input: Schema.toEncoded(binding.input),
                  })
                : binding.scope === "environment"
                  ? Schema.Struct({ input: Schema.toEncoded(binding.input) })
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
          : isPreviewObservation(binding)
            ? imageResult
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
      .annotate(
        Tool.Destructive,
        binding.declaration.access === "command" && !isPluginDataTool(binding),
      )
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
          (!binding.nativeInput || McpInvocationContext.hasNativeInput()) &&
          (!McpInvocationContext.linkedCallersOnly() ||
            (linkedEnvironments && McpInvocationContext.hiddenWhileLinksOff())),
      );
  });
  const peerTargets = bindings.flatMap((binding, index) => {
    const operation = operations[index];
    return operation === undefined ? [] : [{ binding, tool: tools[index]!, operation }];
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
    .annotate(Tool.Title, "Click feature preview")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true)
    .annotate(
      McpSchema.EnabledWhen,
      () =>
        !McpInvocationContext.linkedCallersOnly() &&
        served().some(
          (binding) =>
            isPreviewObservation(binding) &&
            binding.isCurrent() &&
            (!binding.nativeInput || McpInvocationContext.hasNativeInput()),
        ),
    );
  const toolkit = Toolkit.make(...tools, ...(previewBindings.length === 0 ? [] : [previewClick]));
  return { toolkit, tools, operations, previewBindings, peerTargets, previewClick };
};

/**
 * Serves each declared feature tool as a T3 MCP tool. Reads opted into linked environments also
 * take `environmentId`, and a local read receives one hop of linked reads for its calling turn.
 */
export const make = (
  dispatch: ToolDispatch,
  commits: DomainCommit.DomainCommit["Service"] | undefined,
  previews?: FeaturePreviews.FeaturePreviews["Service"],
  nativeInputAccess?: NativeInputAccess.NativeInputAccess["Service"],
  served?: () => ReadonlyArray<FeatureToolBinding>,
) => {
  const bindings: ReadonlyArray<FeatureToolBinding> = servedBindings(dispatch, previews);
  const { toolkit, tools, operations, previewBindings, peerTargets, previewClick } =
    describeFeatureTools(bindings, served);
  const clickPreview = Effect.fn("FeatureMcpTool.clickPreview")(function* (
    input: typeof previewClickInput.Type,
  ) {
    const { invocation } = yield* requireFeatureCaller();
    if (invocation.client?.linked === true) return yield* featureUnavailableToLink;
    const threadId = input.threadId ?? invocation.thread?.threadId;
    if (threadId === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Specify threadId when clicking a feature preview outside a T3 thread.",
      });
    if (previews === undefined) return yield* new PluginPreviewError({ code: "unavailable" });
    const context = yield* Effect.context<
      McpInvocationContext.McpInvocationContext | ThreadManagement.ThreadManagementService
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
      if (invocation.isSessionCurrent && !(yield* invocation.isSessionCurrent))
        return yield* new PluginPreviewError({ code: "forbidden" });
    }).pipe(
      Effect.provide(context),
      Effect.tapError((error) =>
        Effect.logDebug("Native preview input denied", { errorType: error._tag }),
      ),
      Effect.mapError(() => new PluginPreviewError({ code: "forbidden" })),
    );
    yield* previews.click(
      {
        sessionId: input.sessionId,
        incarnation: input.incarnation,
        mediaId: input.mediaId,
        x: input.x,
        y: input.y,
        environmentId: invocation.environmentId,
        threadId,
      },
      {
        scopes: [AuthNativeInputScope],
        authorizeInput,
        ...(invocation.thread?.nativeInput === "installed" &&
          !invocation.client &&
          threadId === invocation.thread.threadId && {
            nativeInputSessionId: invocation.thread.providerSessionId,
          }),
      },
    );
    return {};
  });
  /**
   * `invoke` admitted a linked caller to an environment tool only, and McpToolAccess held a
   * thread's agent to its own project.
   */
  const invokeThreadlessTool = Effect.fn("FeatureMcpTool.invokeThreadless")(function* (
    binding: FeatureToolBinding,
    invocation: McpInvocationContext.McpInvocationScope,
    sessionId: string,
    input: {
      readonly projectId?: ProjectId;
      readonly input: unknown;
      readonly commandId?: CommandId;
      readonly confirmed?: true;
    },
  ) {
    const inProject = binding.scope === "project";
    const projectId = inProject
      ? (input.projectId ?? (yield* readCaller()).caller?.projectId)
      : undefined;
    if (inProject && projectId === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Specify projectId when calling a project tool outside a T3 thread.",
      });
    const requestId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
    const linked = invocation.client?.linked === true;
    const reads =
      !linked && invocation.capabilities.has("project-code")
        ? [AuthOrchestrationReadScope, AuthFilesystemReadScope]
        : [AuthOrchestrationReadScope];
    const target = {
      name: binding.name,
      environmentId: invocation.environmentId,
      ...(projectId !== undefined && { projectId }),
      requestId,
      input: input.input,
    };
    const peer = linked ? ({ mode: "incoming" } as const) : undefined;
    const { commandId } = input;
    if (binding.declaration.access === "command" && commandId === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A feature command tool requires a commandId for safe retries.",
      });
    const sessionEnded = Effect.gen(function* () {
      return invocation.isSessionCurrent !== undefined && !(yield* invocation.isSessionCurrent);
    });
    if (commandId === undefined) {
      const answer = yield* Effect.result(
        dispatch.invokeTool({ ...target, ...(peer && { peer }) }, { sessionId, scopes: reads }),
      );
      if (!binding.isCurrent() || (yield* sessionEnded)) return yield* callerRequired;
      return yield* Effect.fromResult(answer);
    }
    if (commits === undefined)
      return yield* new PluginCommandError({
        requestId,
        commandId,
        code: "unavailable",
        retryable: false,
      });
    const answer = yield* dispatch
      .invokeCommandTool(
        { ...target, commandId, ...(input.confirmed && { confirmed: input.confirmed }) },
        {
          sessionId,
          ...(invocation.thread &&
            !invocation.client && { callerThreadId: invocation.thread.threadId }),
          scopes: [AuthOrchestrationOperateScope, ...reads],
        },
      )
      .pipe(Effect.provideService(DomainCommit.DomainCommit, commits), Effect.result);
    if (yield* sessionEnded) return yield* callerRequired;
    return yield* Effect.fromResult(answer);
  });
  const handlers: McpToolAccess.Handlers<typeof toolkit.tools> = Object.fromEntries([
    ...tools.map((tool, index) => {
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
        readonly confirmed?: true;
      }) {
        const { nativeInput } = binding;
        const scope = yield* McpInvocationContext.McpInvocationContext;
        // Keep this invocation on the set of requests that existed before any asynchronous checks.
        const requests =
          nativeInput && scope.thread
            ? previews?.nativeInputRequests(scope.thread.threadId)
            : undefined;
        const { invocation, sessionId } = yield* requireFeatureCaller();
        const linked = invocation.client?.linked === true;
        // Only a linked environment's forwarded read names the agreed operation, and it must.
        if (input.peerOperation !== undefined && !linked) return yield* featureUnavailableToLink;
        if (linked) {
          const refusal = linkedReadRefusal({
            namesThisEnvironment: input.environmentId === invocation.environmentId,
            served: operation,
            requested: input.peerOperation,
            linksOn: invocation.linkedEnvironments !== false,
            scope: binding.scope,
            namesThread: input.threadId !== undefined,
          });
          if (refusal !== undefined) return yield* linkedReadFailures[refusal];
        }
        if (input.environmentId !== undefined && input.environmentId !== invocation.environmentId) {
          if (input.threadId === undefined && binding.scope === "thread")
            return yield* linkedThreadRequired;
          if (operation === undefined || !invocation.thread) return yield* featureUnavailableToLink;
          const bound = yield* bindPeerReads(binding, invocation.thread.threadId, peerTargets);
          if (!bound) return yield* featureUnavailableToLink;
          return yield* bound
            .forward(
              {
                environmentId: input.environmentId,
                ...(input.threadId !== undefined && { threadId: input.threadId }),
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
        if (binding.scope !== "thread")
          return yield* invokeThreadlessTool(binding, invocation, sessionId, input);
        const threadId = input.threadId ?? invocation.thread?.threadId;
        if (threadId === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Specify threadId when calling a feature tool outside a T3 thread.",
          });
        let native: FeaturePreviews.NativeInputCaller | undefined;
        // Stop needs no grant, so revoked access still has a way out.
        const grant = nativeInput && !nativeInput.stop ? nativeInputAccess?.current() : undefined;
        if (nativeInput) {
          if (
            invocation.thread?.nativeInput !== "installed" ||
            invocation.thread.threadId !== threadId ||
            invocation.client
          )
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: `${nativeInput.title} requires the owning thread on the execution Mac.`,
            });
          const caller = yield* readCaller();
          yield* assertLiveCaller(caller);
          yield* assertNotLinked(caller, `use ${nativeInput.title}`);
          const runId = caller.caller?.activeRunId;
          const request = runId && requests?.get(runId);
          if (
            !request ||
            !servesRequest(nativeInput.continues, request.continues) ||
            !invocation.isSessionCurrent ||
            !invocation.thread.nativeInputSessionActive ||
            previews?.nativeInputRequests(threadId)?.get(request.runId) !== request
          )
            return yield* nativeInputRequestRequired(nativeInput);
          const threads = caller.threads;
          const { providerInstanceId, nativeInputSessionActive } = invocation.thread;
          const stopping = nativeInput.stop;
          native = {
            request,
            sessionId,
            isCurrent: Effect.gen(function* () {
              if (!(yield* nativeInputSessionActive)) return false;
              const shell = yield* threads.getThreadShell(threadId);
              return (
                shell !== null &&
                shell.deletedAt === null &&
                isLiveCallerShell(shell, providerInstanceId) &&
                shell.activeRunId === request.runId &&
                !shell.linkOrigin &&
                (stopping ||
                  (shell.runtimeMode === "full-access" && shell.interactionMode === "default"))
              );
            }).pipe(Effect.orElseSucceed(() => false)),
          };
          if (!stopping) {
            if (grant === undefined) return yield* nativeInputAccessOff(nativeInput.title);
            yield* assertFullAccess(
              caller,
              `${nativeInput.title} requires full-access/default permission.`,
            );
            if (
              invocation.runtimeModeCeiling !== undefined &&
              invocation.runtimeModeCeiling !== "full-access"
            )
              return yield* new OrchestratorMcpFailure({
                code: "capability_denied",
                message: "Computer Use is restricted by policy.",
              });
          }
        }
        const random = yield* SecureRandom.SecureRandom;
        if (binding.declaration.access === "command") {
          if (input.commandId === undefined)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A feature command tool requires a commandId for safe retries.",
            });
          const requestId = yield* random.uuidV4();
          // Data commands run unasked, so a thread's agent keeps to its own project.
          const ownProject = isPluginDataTool(binding)
            ? (yield* readCaller()).caller?.projectId
            : undefined;
          if (commits === undefined)
            return yield* new PluginCommandError({
              requestId,
              commandId: input.commandId,
              code: "unavailable",
              retryable: false,
            });
          const answer = yield* dispatch
            .invokeCommandTool(
              {
                name: tool.name,
                environmentId: invocation.environmentId,
                threadId,
                ...(ownProject !== undefined && { projectId: ownProject }),
                requestId,
                commandId: input.commandId,
                input: input.input,
                ...(input.confirmed && { confirmed: input.confirmed }),
                ...(input.expectedRevision === undefined
                  ? {}
                  : { expectedRevision: input.expectedRevision }),
              },
              {
                sessionId,
                ...(invocation.thread &&
                  !invocation.client && { callerThreadId: invocation.thread.threadId }),
                scopes: [AuthOrchestrationOperateScope],
              },
            )
            .pipe(Effect.provideService(DomainCommit.DomainCommit, commits), Effect.result);
          // Revoking a session is how its permission ends. The command may be saved. The same command
          // ID returns its answer to a T3 thread's next session, but an outside client that signs in
          // again is a new caller, so the ID runs the command again.
          if (invocation.isSessionCurrent && !(yield* invocation.isSessionCurrent))
            return yield* callerRequired;
          return yield* Effect.fromResult(answer);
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
            ...(native && { nativeInput: native }),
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
        if (
          native &&
          !nativeInput?.stop &&
          (!(yield* native.isCurrent) ||
            previews?.nativeInputRequests(threadId)?.get(native.request.runId) !== native.request)
        )
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `The ${nativeInput?.title ?? "native input"} request has ended.`,
          });
        if (nativeInput && grant !== undefined && nativeInputAccess?.current()?.id !== grant.id)
          return yield* nativeInputAccessOff(nativeInput.title);
        return yield* Effect.fromResult(result);
      });
      const projectOf = (input: { readonly projectId?: ProjectId }) => input.projectId;
      if (binding.scope === "project")
        return [
          tool.name,
          McpToolAccess.withinProject(
            projectOf,
            binding.declaration.access === "read"
              ? McpToolAccess.reads(invoke)
              : binding.declaration.effects === "data"
                ? McpToolAccess.writes(invoke, {
                    linkedCallers: { refused: "change a project's plugin data" },
                  })
                : McpToolAccess.writesOwnerWork("run feature commands with host effects", invoke),
          ),
        ];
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
    ...(previewBindings.length === 0
      ? []
      : [[previewClick.name, McpToolAccess.writesWithCapability(clickPreview)]]),
  ]);
  const content = Object.fromEntries(previewBindings.map(({ name }) => [name, imageContent]));
  return { toolkit, handlers: McpToolAccess.toLayer(toolkit, handlers), content };
};
