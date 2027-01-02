import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PluginCommandConfirmation } from "@t3tools/contracts/pluginScreens";
import { PluginPreviewHandle, PluginPreviewObservation } from "@t3tools/contracts/pluginPreview";
import {
  PluginCommandError,
  PluginCommandInput,
  PluginOperationError,
  PluginOperationInput,
  PluginOperationJson,
  type PluginCommandResult,
  type PluginOperationResult,
  type PluginOperationScope,
} from "@t3tools/contracts/plugins";
import type {
  FeatureOperation,
  FeatureOperationScope,
  FeaturePluginIdentity,
} from "@t3tools/plugin-api/feature";
import type {
  FeatureNativeInputContinuation,
  FeaturePluginRelease,
  FeatureToolDeclaration,
} from "@t3tools/plugin-api/feature-release";
import type { FeaturePreviewGeometry } from "@t3tools/plugin-api/feature-preview";
import type { FeatureInvocation, ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DomainCommit from "./DomainCommit.ts";
import { featureToolName } from "./canonicalIdentity.ts";
import { stableId } from "./DomainPlanner.ts";
import type * as FeaturePreviews from "./FeaturePreviews.ts";
import type { FeaturePrincipal } from "./FeatureRuntime.ts";
import { sameAdmittedThread } from "./featureWorkerReadAdmission.ts";
import { nativeInputTitle } from "./NativeInput.ts";

export interface FeatureToolBinding extends FeaturePluginIdentity {
  readonly name: string;
  readonly generation: string;
  readonly declaration: FeatureToolDeclaration;
  /** The scope its operation or command declares. */
  readonly scope: FeatureOperationScope;
  readonly version: string;
  /** What its command asks the user first. */
  readonly confirm?: PluginCommandConfirmation;
  readonly input: Schema.Codec<unknown, unknown>;
  readonly output: Schema.Codec<unknown, unknown>;
  readonly isCurrent: () => boolean;
  /**
   * Set on every tool of a plugin whose release declares native input. `stop` is true for the
   * tool that ends its session, and `title` is what the user sees the plugin called.
   */
  readonly nativeInput?: {
    readonly stop: boolean;
    readonly title: string;
    /** What the release declares to keep a user's request open. Absent is the strict rule. */
    readonly continues?: ReadonlyArray<FeatureNativeInputContinuation>;
  };
}

export type FeaturePeerAccess =
  | { readonly mode: "incoming" }
  | {
      readonly mode: "outgoing";
      readonly projectId: PluginOperationScope["projectId"];
      readonly reads: Required<Pick<FeatureInvocation["Service"], "listPeers" | "readPeer">>;
    };

export interface FeatureToolInput {
  readonly requireProjectRoot?: boolean;
  readonly peer?: FeaturePeerAccess;
  /**
   * Required by a project tool and refused by an environment tool. For a thread tool, the project
   * the thread must be in.
   */
  readonly projectId?: PluginOperationScope["projectId"];
  readonly name: string;
  readonly environmentId: EnvironmentId;
  /** Required by a thread tool, and refused by any other. */
  readonly threadId?: ThreadId;
  readonly requestId: string;
  readonly input: unknown;
  readonly deadlineMs?: number;
}

interface FeatureCommandToolInput extends Omit<FeatureToolInput, "peer" | "deadlineMs"> {
  readonly commandId: CommandId;
  readonly expectedRevision?: number;
  readonly confirmed?: true;
}

export interface FeatureCommandPrincipal extends FeaturePrincipal {
  /** Set from a T3 thread's own MCP credential, never from tool input. */
  readonly callerThreadId?: ThreadId;
}

/** A preview-observation tool carries the exact agent frame its handler observed. */
export interface FeatureToolResult extends PluginOperationResult {
  readonly image?: {
    readonly bytes: Uint8Array;
    readonly mimeType: "image/png" | "image/jpeg";
    readonly geometry?: typeof FeaturePreviewGeometry.Type;
  };
}

export interface ToolDispatch {
  readonly tools: ReadonlyArray<FeatureToolBinding>;
  readonly invokeTool: (
    input: FeatureToolInput,
    principal: FeaturePrincipal,
  ) => Effect.Effect<FeatureToolResult, PluginOperationError>;
  readonly invokeCommandTool: (
    input: FeatureCommandToolInput,
    principal: FeatureCommandPrincipal,
  ) => Effect.Effect<PluginCommandResult, PluginCommandError, DomainCommit.DomainCommit>;
}

export function compileFeatureTools(
  release: FeaturePluginRelease,
  generation: string,
  operations: ReadonlyMap<
    string,
    Pick<FeatureOperation<unknown, unknown, unknown>, "version" | "scope" | "input" | "output"> & {
      readonly requiresCheckout?: boolean | undefined;
    }
  >,
  domains: ServerFeaturePlugin["domains"],
  isCurrent: () => boolean,
  registered: ReadonlyArray<FeatureToolBinding> = [],
): ReadonlyArray<FeatureToolBinding> {
  // Some providers expose dashes as underscores. They must still resolve to one binding.
  const providerName = (name: string) => name.replaceAll("-", "_");
  const names = new Set(registered.map(({ name }) => providerName(name)));
  const tools: FeatureToolBinding[] = [];
  const { nativeInput } = release;
  for (const declaration of release.tools ?? []) {
    const name = featureToolName(release.pluginId, declaration.localId);
    if (names.has(providerName(name)))
      throw new Error(`Feature tool '${name}' conflicts with another registered tool.`);
    names.add(providerName(name));
    const definition =
      declaration.access === "read"
        ? operations.get(declaration.operationId)
        : domains
            ?.find((domain) => domain.declaration.localId === declaration.domainId)
            ?.commands.find(
              (command) =>
                command.localId === declaration.commandId &&
                command.version === declaration.commandVersion,
            );
    if (!definition) throw new Error("A feature tool has no matching implementation.");
    if (
      "requiresCheckout" in definition &&
      definition.requiresCheckout &&
      declaration.linkedEnvironments
    )
      throw new Error("A linked feature tool cannot require a checkout.");
    Schema.toJsonSchemaDocument(Schema.toEncoded(definition.input));
    Schema.toJsonSchemaDocument(Schema.toEncoded(definition.output));
    tools.push(
      Object.freeze({
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        generation,
        name,
        declaration: Object.freeze({ ...declaration }),
        scope: definition.scope ?? "thread",
        version: definition.version,
        ...("confirm" in definition && definition.confirm && { confirm: definition.confirm }),
        input: definition.input,
        output: definition.output,
        isCurrent,
        ...(nativeInput && {
          nativeInput: Object.freeze({
            stop: declaration.access === "read" && declaration.operationId === nativeInput.stop,
            title: nativeInputTitle(release) ?? release.pluginId,
            ...(nativeInput.continues && { continues: nativeInput.continues }),
          }),
        }),
      }),
    );
  }
  return Object.freeze(tools);
}

const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);
const decodePreviewToolResult = Schema.decodeUnknownEffect(
  Schema.Struct({ handle: PluginPreviewHandle, observation: PluginPreviewObservation }),
);
const decodeCommandRequest = Schema.decodeUnknownEffect(PluginCommandInput);
const isRequestId = Schema.is(PluginOperationInput.fields.requestId);
const isCommandId = Schema.is(CommandId);

export function makeToolDispatch(
  tools: ReadonlyArray<FeatureToolBinding>,
  environmentId: EnvironmentId,
  projects: ProjectStore.ProjectStoreV2["Service"],
  threads: ProjectionStore.ProjectionStoreV2["Service"],
  invoke: (
    request: PluginOperationInput,
    principal: FeaturePrincipal,
    tool: FeatureToolInput,
    delivery?: FeaturePreviews.FeaturePreviewDelivery,
  ) => Effect.Effect<PluginOperationResult, PluginOperationError>,
  previews?: FeaturePreviews.FeaturePreviews["Service"],
): ToolDispatch {
  const invokeTool: ToolDispatch["invokeTool"] = Effect.fn("FeatureRuntime.invokeTool")(
    function* (input, principal) {
      const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
      const failure = (code: PluginOperationError["code"]) =>
        new PluginOperationError({ requestId, code, retryable: false });
      if (!principal.scopes.includes(AuthOrchestrationReadScope))
        return yield* failure("forbidden");
      if (input.environmentId !== environmentId) return yield* failure("invalid-scope");
      const tool = tools.find((entry) => entry.name === input.name);
      if (!tool?.isCurrent()) return yield* failure("unavailable");
      if (
        tool.declaration.access !== "read" ||
        (input.peer?.mode === "incoming" && !tool.declaration.linkedEnvironments)
      )
        return yield* failure("forbidden");
      const media = tool.declaration.resultMedia;
      if (media !== undefined && (previews === undefined || input.peer !== undefined))
        return yield* failure("unavailable");
      if (!isRequestId(input.requestId)) return yield* failure("invalid-input");
      const sessionId = principal.sessionId;
      const { threadId, projectId, peer } = input;
      const resolveScope = Effect.gen(function* () {
        if (tool.scope === "environment")
          return projectId !== undefined || threadId !== undefined || peer?.mode === "outgoing"
            ? yield* failure("invalid-scope")
            : { type: "environment" as const, environmentId };
        if (tool.scope === "project")
          return projectId === undefined || threadId !== undefined || peer !== undefined
            ? yield* failure("invalid-scope")
            : { type: "project" as const, environmentId, projectId };
        if (threadId === undefined) return yield* failure("invalid-scope");
        const thread = yield* threads
          .findThread(threadId)
          .pipe(Effect.mapError(() => failure("internal")));
        if (
          !thread ||
          thread.id !== threadId ||
          thread.deletedAt !== null ||
          (projectId !== undefined && projectId !== thread.projectId) ||
          (peer?.mode === "outgoing" && peer.projectId !== thread.projectId)
        )
          return yield* failure("invalid-scope");
        return { environmentId, projectId: thread.projectId, threadId: thread.id };
      });
      const scope = yield* resolveScope;
      const value = yield* decodeJson(input.input).pipe(
        Effect.mapError(() => failure("invalid-input")),
      );
      if (!tool.isCurrent() || sessionId !== principal.sessionId)
        return yield* failure("unavailable");
      const request: PluginOperationInput = {
        pluginId: tool.pluginId,
        releaseId: tool.releaseId,
        generation: tool.generation,
        operationId: tool.declaration.operationId,
        operationVersion: tool.version,
        requestId,
        scope,
        input: value,
        ...(input.deadlineMs !== undefined && { deadlineMs: input.deadlineMs }),
      };
      if (media === undefined || previews === undefined)
        return yield* invoke(request, principal, input);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const delivery = yield* previews.bindDelivery();
          const result = yield* invoke(request, principal, input, delivery);
          const { handle, observation } = yield* decodePreviewToolResult(result.value).pipe(
            Effect.mapError(() => failure("internal")),
          );
          const frame = yield* delivery
            .read(handle, observation.mediaId)
            .pipe(Effect.mapError(() => failure("unavailable")));
          if (
            !tool.isCurrent() ||
            principal.sessionId !== sessionId ||
            !principal.scopes.includes(AuthOrchestrationReadScope)
          )
            return yield* failure("unavailable");
          return {
            ...result,
            image: {
              bytes: frame.bytes,
              mimeType: frame.contentType,
              ...(frame.image.geometry === undefined ? {} : { geometry: frame.image.geometry }),
            },
          };
        }),
      );
    },
  );

  const invokeCommandTool: ToolDispatch["invokeCommandTool"] = Effect.fn(
    "FeatureRuntime.invokeCommandTool",
  )(function* (input, principal) {
    const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
    const commandId = isCommandId(input.commandId)
      ? input.commandId
      : CommandId.make("invalid-command");
    const failure = (code: PluginCommandError["code"]) =>
      new PluginCommandError({ requestId, commandId, code, retryable: false });
    if (!principal.scopes.includes(AuthOrchestrationOperateScope) || "peer" in input)
      return yield* failure("forbidden");
    if (input.environmentId !== environmentId) return yield* failure("invalid-scope");
    const tool = tools.find((entry) => entry.name === input.name);
    if (!tool?.isCurrent()) return yield* failure("unavailable");
    if (tool.declaration.access !== "command") return yield* failure("forbidden");
    if (!isCommandId(input.commandId) || !isRequestId(input.requestId))
      return yield* failure("invalid-input");
    const sessionId = principal.sessionId;
    // Reissuing a thread's credential gives its agent a new MCP session, so the thread owns its
    // retries and receipts. The key's first part keeps them apart from every client session.
    const { effects } = tool.declaration;
    const callerThreadId = principal.callerThreadId;
    const callerKey =
      callerThreadId === undefined ? ["mcp", sessionId] : ["mcp-thread", callerThreadId];
    const caller =
      callerThreadId === undefined
        ? principal
        : { ...principal, sessionId: `thread:${callerThreadId}` };
    const resolveThread = Effect.gen(function* () {
      if (input.threadId === undefined) return yield* failure("invalid-scope");
      const thread = yield* threads
        .findThread(input.threadId)
        .pipe(Effect.mapError(() => failure("internal")));
      if (
        !thread ||
        thread.id !== input.threadId ||
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        (input.projectId !== undefined && input.projectId !== thread.projectId) ||
        (input.requireProjectRoot && thread.worktreePath !== null)
      )
        return yield* failure("invalid-scope");
      return thread;
    });
    const resolve = Effect.gen(function* () {
      if (tool.scope === "environment") {
        if (input.projectId !== undefined || input.threadId !== undefined)
          return yield* failure("invalid-scope");
        return { thread: undefined, project: undefined };
      }
      if (tool.scope === "project" && input.threadId !== undefined)
        return yield* failure("invalid-scope");
      const thread = tool.scope === "project" ? undefined : yield* resolveThread;
      const projectId = thread?.projectId ?? input.projectId;
      if (projectId === undefined) return yield* failure("invalid-scope");
      const project = yield* projects
        .get(projectId)
        .pipe(Effect.mapError(() => failure("internal")));
      if (
        Option.isNone(project) ||
        project.value.archivedAt !== null ||
        project.value.deletedAt !== null
      )
        return yield* failure("invalid-scope");
      if (principal.sessionId !== sessionId) return yield* failure("unavailable");
      if (!principal.scopes.includes(AuthOrchestrationOperateScope))
        return yield* failure("forbidden");
      return { thread, project: project.value };
    });
    const { thread, project } = yield* resolve;
    // Checked only before the command runs. A plugin that turns off afterwards may have saved it,
    // and an agent told "unavailable" would do the work again under a new command ID.
    if (!tool.isCurrent()) return yield* failure("unavailable");
    const request = yield* decodeCommandRequest({
      pluginId: tool.pluginId,
      releaseId: tool.releaseId,
      generation: tool.generation,
      domainId: tool.declaration.domainId,
      commandName: tool.declaration.commandId,
      commandVersion: tool.declaration.commandVersion,
      requestId,
      commandId: CommandId.make(stableId(...callerKey, tool.name, effects, commandId)),
      scope:
        project === undefined
          ? { type: "environment", environmentId }
          : thread === undefined
            ? { type: "project", environmentId, projectId: project.projectId }
            : { environmentId, projectId: thread.projectId, threadId: thread.id },
      input: input.input,
      ...(input.confirmed && { confirmed: input.confirmed }),
      ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
    }).pipe(Effect.mapError(() => failure("invalid-input")));
    const commits = yield* DomainCommit.DomainCommit;
    const outcome = yield* Effect.result(
      commits.execute(request, caller, {
        effects,
        derivedCommandId: true,
        ...(callerThreadId !== undefined && {
          legacyCommandId: (session: string) =>
            stableId("mcp", session, tool.name, effects, commandId),
        }),
      }),
    );
    const latest = yield* resolve;
    if (
      (thread !== undefined &&
        (latest.thread === undefined || !sameAdmittedThread(latest.thread, thread))) ||
      latest.project?.createdAt !== project?.createdAt ||
      latest.project?.workspaceRoot !== project?.workspaceRoot
    )
      return yield* failure("invalid-scope");
    const result = yield* Effect.fromResult(outcome).pipe(
      Effect.mapError(
        ({ code, retryable, pluginError, confirmationRequired }) =>
          new PluginCommandError({
            requestId,
            commandId,
            code,
            retryable,
            ...(pluginError !== undefined && { pluginError }),
            ...(confirmationRequired && { confirmationRequired }),
          }),
      ),
    );
    return { ...result, commandId };
  });
  return { tools, invokeTool, invokeCommandTool };
}
