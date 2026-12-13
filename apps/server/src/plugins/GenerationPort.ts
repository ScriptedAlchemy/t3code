import { ModelSelection, PluginOperationJson, type TextGenerationError } from "@t3tools/contracts";
import type { FeatureTaskClaim } from "@t3tools/plugin-api/feature-domain";
import {
  FeatureGeneration,
  FeatureGenerationError,
  FeatureGenerationPolicy,
  type FeatureGenerationCapabilities,
  type FeatureGenerationRequest,
  type FeatureProviderRequest,
} from "@t3tools/plugin-api/feature-generation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GenerationWorkspace from "./GenerationWorkspace.ts";
import * as FeatureProviders from "../textGeneration/FeatureProviders.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";

interface GenerationTaskBinding {
  readonly claim: FeatureTaskClaim;
  readonly isCurrent: () => boolean;
}

export class GenerationPort extends Context.Service<
  GenerationPort,
  {
    readonly forTask: (
      binding: GenerationTaskBinding,
    ) => Effect.Effect<FeatureGeneration["Service"], never, Scope.Scope>;
  }
>()("t3/plugins/GenerationPort") {}

const Request = Schema.Struct({
  modelSelection: ModelSelection,
  prompt: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32_768)),
  policy: FeatureGenerationPolicy,
  workspaceFiles: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4),
    ),
  ),
  purpose: Schema.optionalKey(
    Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(128)),
  ),
  maxOutputTokens: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16_384 })),
  ),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30_000 })),
  ),
});
const decodeRequest = Schema.decodeUnknownEffect(Request);
const decodeModelSelection = Schema.decodeUnknownEffect(ModelSelection);
const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);
const encodeJsonSchema = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const ToolCall = Schema.Struct({
  readWorkspaceFiles: Schema.Array(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  ).check(Schema.isMaxLength(4)),
});
const encodeFileNames = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const providerError = (error: TextGenerationError, retryable = true) =>
  new FeatureGenerationError({
    code: Schema.isSchemaError(error.cause) ? "invalid-output" : "provider",
    retryable: retryable && !Schema.isSchemaError(error.cause),
  });
const encodeMessage = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ role: Schema.String, text: Schema.String })),
);
const capabilities: FeatureGenerationCapabilities = Object.freeze({
  tools: Object.freeze(["none"] as const),
  history: Object.freeze(["isolated"] as const),
  workspace: Object.freeze(["none"] as const),
  userInstructions: Object.freeze(["none"] as const),
  maxOutputTokens: 16_384,
  maxTimeoutMs: 30_000,
  maxPromptBytes: 65_536,
});

const make = Effect.gen(function* () {
  const providers = yield* Effect.serviceOption(FeatureProviders.FeatureProviders);
  const generators = yield* TextGenerators.TextGenerators;
  const outbox = yield* EffectOutbox.EffectOutboxV2;

  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const vcs = yield* Effect.serviceOption(VcsProcess.VcsProcess);
  const hasWorkspace = Option.isSome(projections) && Option.isSome(projects) && Option.isSome(vcs);
  const supported: FeatureGenerationCapabilities = Object.freeze({
    ...capabilities,
    ...(Option.isSome(projections)
      ? { history: Object.freeze(["isolated", "thread"] as const) }
      : {}),
    ...(hasWorkspace
      ? {
          workspace: Object.freeze(["none", "read-only"] as const),
          tools: Object.freeze(["none", "read-only"] as const),
        }
      : {}),
  });

  return GenerationPort.of({
    forTask: Effect.fn("GenerationPort.forTask")(function* (binding) {
      const scope = yield* Effect.scope;
      const fence = Object.freeze({
        effectId: binding.claim.taskId,
        workerId: binding.claim.workerId,
        attemptCount: binding.claim.attempt,
      });
      const { threadId, projectId } = binding.claim.scope;
      const isCurrent = binding.isCurrent;
      let active = true;
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          active = false;
        }),
      );

      const assertCurrent = Effect.fn("GenerationPort.assertCurrent")(function* () {
        if (!active || !isCurrent())
          return yield* new FeatureGenerationError({ code: "unavailable", retryable: true });
        const current = yield* outbox
          .isClaimCurrent(fence)
          .pipe(
            Effect.mapError(
              () => new FeatureGenerationError({ code: "internal", retryable: true }),
            ),
          );
        if (!current) return yield* new FeatureGenerationError({ code: "stale", retryable: false });
        if (!active || !isCurrent())
          return yield* new FeatureGenerationError({ code: "unavailable", retryable: true });
      });

      const dispatch = Effect.fn("GenerationPort.dispatch")(function* <Output>(
        request: FeatureGenerationRequest<Output>,
        route: { readonly revision: unknown } | "generator",
      ) {
        const input = yield* decodeRequest(request).pipe(
          Effect.mapError(
            () => new FeatureGenerationError({ code: "invalid-input", retryable: false }),
          ),
        );
        if (
          (input.policy.tools === "read-only" &&
            (!hasWorkspace || input.policy.workspace !== "read-only")) ||
          (input.policy.history === "thread" && Option.isNone(projections)) ||
          (input.policy.workspace === "read-only" && !hasWorkspace) ||
          Object.keys(input.modelSelection.options ?? {}).length !== 0
        )
          return yield* new FeatureGenerationError({ code: "unsupported", retryable: false });
        if ((input.policy.workspace === "read-only") !== (input.workspaceFiles !== undefined))
          return yield* new FeatureGenerationError({ code: "invalid-input", retryable: false });
        if (input.policy.tools === "read-only" && (input.maxOutputTokens ?? 4096) < 2)
          return yield* new FeatureGenerationError({ code: "invalid-input", retryable: false });
        if (!Schema.isSchema(request.output))
          return yield* new FeatureGenerationError({ code: "invalid-input", retryable: false });
        const output = request.output;
        const schema = yield* Effect.try({
          try: () => {
            const document = Schema.toJsonSchemaDocument(Schema.toEncoded(output), {
              onExcessProperty: "error",
            });
            return {
              ...document.schema,
              ...(document.definitions ? { $defs: document.definitions } : {}),
            };
          },
          catch: () => new FeatureGenerationError({ code: "invalid-input", retryable: false }),
        }).pipe(
          Effect.flatMap(encodeJsonSchema),
          Effect.mapError(
            () => new FeatureGenerationError({ code: "invalid-input", retryable: false }),
          ),
        );

        const selection = Object.freeze({
          instanceId: input.modelSelection.instanceId,
          model: input.modelSelection.model,
        });
        const execution = Effect.gen(function* () {
          yield* assertCurrent();
          if (route !== "generator") {
            if (Option.isNone(providers))
              return yield* new FeatureGenerationError({ code: "unsupported", retryable: false });
            const prompt = input.prompt + "\n\nReturn only JSON matching this schema:\n" + schema;
            if (new TextEncoder().encode(prompt).byteLength > capabilities.maxPromptBytes)
              return yield* new FeatureGenerationError({ code: "invalid-input", retryable: false });
            return yield* providers.value
              .generate({
                claim: binding.claim,
                modelSelection: selection,
                revision: typeof route.revision === "string" ? route.revision : undefined,
                prompt,
                outputSchema: Schema.toEncoded(output),
                assertCurrent,
              })
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "FeatureGenerationError" ? error : providerError(error, false),
                ),
              );
          }
          const runner = yield* generators.runner(selection.instanceId);
          if (runner === undefined)
            return yield* new FeatureGenerationError({ code: "unsupported", retryable: false });
          yield* assertCurrent();
          const inherit = input.policy.userInstructions === "inherit";
          if (inherit && !runner.featureInstructions)
            return yield* new FeatureGenerationError({ code: "unsupported", retryable: false });
          const taskPrompt = inherit
            ? "User instructions for this generator:\n" +
              runner.featureInstructions +
              "\n\n" +
              input.prompt
            : input.prompt;
          let prompt = taskPrompt + "\n\nReturn only JSON matching this schema:\n" + schema;
          if (new TextEncoder().encode(prompt).byteLength > 65_536)
            return yield* new FeatureGenerationError({ code: "invalid-input", retryable: false });
          let outputBudget = input.maxOutputTokens ?? 4096;
          if (
            (input.policy.history === "thread" || input.workspaceFiles) &&
            Option.isSome(projections)
          ) {
            const store = projections.value;
            const readError = () =>
              new FeatureGenerationError({ code: "internal", retryable: true });
            const readThread = Effect.fn("GenerationPort.readClaimedThread")(function* () {
              const thread = yield* store.getThreadShell(threadId).pipe(Effect.mapError(readError));
              if (!thread || thread.projectId !== projectId || thread.deletedAt !== null)
                return yield* new FeatureGenerationError({ code: "stale", retryable: false });
              return thread;
            });
            const thread = yield* readThread();
            let workspaceRoot: string | undefined;
            if (input.workspaceFiles && Option.isSome(projects) && Option.isSome(vcs)) {
              const project = yield* projects.value.get(projectId).pipe(Effect.mapError(readError));
              if (Option.isNone(project))
                return yield* new FeatureGenerationError({ code: "stale", retryable: false });
              const cwd = thread.worktreePath ?? project.value.workspaceRoot;
              workspaceRoot = cwd;
              let files = input.workspaceFiles;
              if (input.policy.tools === "read-only") {
                // This tool uses a bounded structured reply. The host verifies every selected
                // index before it reads content, and retains the original total token ceiling.
                const names = yield* encodeFileNames(files).pipe(Effect.mapError(readError));
                const toolPrompt =
                  taskPrompt +
                  '\n\nSelect workspace files needed for this task. Return only JSON of the form {"readWorkspaceFiles":[0]}. Use zero-based indices from this list, or [] to skip reading. File paths (JSON):\n' +
                  names;
                if (new TextEncoder().encode(toolPrompt).byteLength > 65_536)
                  return yield* new FeatureGenerationError({
                    code: "invalid-input",
                    retryable: false,
                  });
                const toolBudget = Math.min(96, Math.floor(outputBudget / 2));
                outputBudget -= toolBudget;
                yield* assertCurrent();
                const call = yield* runner({
                  operation: "generateFeature",
                  cwd: "",
                  modelSelection: selection,
                  prompt: toolPrompt,
                  outputSchema: ToolCall,
                  maxOutputTokens: toolBudget,
                }).pipe(Effect.mapError(providerError));
                if (call.readWorkspaceFiles.some((index) => index >= files.length))
                  return yield* new FeatureGenerationError({
                    code: "invalid-output",
                    retryable: false,
                  });
                files = Array.from(new Set(call.readWorkspaceFiles), (index) => files[index]!);
              }
              if (files.length > 0)
                prompt += yield* GenerationWorkspace.readFiles(
                  vcs.value,
                  cwd,
                  files,
                  assertCurrent,
                );
              if (new TextEncoder().encode(prompt).byteLength > 65_536)
                return yield* new FeatureGenerationError({
                  code: "invalid-input",
                  retryable: false,
                });
            }
            if (input.policy.history === "thread") {
              const page = yield* store
                .getTimelinePage(threadId, {
                  view: "messages",
                  beforePosition: Number.MAX_SAFE_INTEGER,
                  limit: 24,
                })
                .pipe(Effect.mapError(readError));
              const history = page.items.flatMap(({ item }) => {
                if (item.type !== "user_message" && item.type !== "assistant_message") return [];
                if (item.textOmitted || (item.type === "assistant_message" && item.streaming))
                  return [];
                return [
                  {
                    role: item.type === "user_message" ? "user" : "assistant",
                    text: item.text.slice(-4096),
                  },
                ];
              });
              const encoder = new TextEncoder();
              const remaining = 65_536 - encoder.encode(prompt).byteLength;
              const selected: string[] = [];
              let size = encoder.encode("\n\nRecent thread messages (JSON lines):\n").byteLength;
              for (const message of history.reverse()) {
                const line = yield* encodeMessage(message).pipe(Effect.mapError(readError));
                size += encoder.encode(line).byteLength + 1;
                if (size > remaining) break;
                selected.push(line);
              }
              if (selected.length > 0)
                prompt =
                  prompt +
                  "\n\nRecent thread messages (JSON lines):\n" +
                  selected.reverse().join("\n");
            }
            // Context acquisition can outlive a deletion, move or workspace switch. Validate
            // the same source again immediately before its contents leave the host.
            const latest = yield* readThread();
            if (
              !Equal.equals(latest.updatedAt, thread.updatedAt) &&
              input.policy.history === "thread"
            )
              return yield* new FeatureGenerationError({ code: "stale", retryable: false });
            if (workspaceRoot !== undefined && Option.isSome(projects)) {
              const project = yield* projects.value.get(projectId).pipe(Effect.mapError(readError));
              if (
                Option.isNone(project) ||
                (latest.worktreePath ?? project.value.workspaceRoot) !== workspaceRoot
              )
                return yield* new FeatureGenerationError({ code: "stale", retryable: false });
            }
            yield* assertCurrent();
          }
          // Context is supplied by the host. The selected API runner has no tools or filesystem.
          return yield* runner({
            operation: "generateFeature",
            cwd: "",
            modelSelection: selection,
            prompt,
            outputSchema: PluginOperationJson,
            maxOutputTokens: outputBudget,
          }).pipe(Effect.mapError(providerError));
        }).pipe(
          Effect.flatMap((result) =>
            Effect.gen(function* () {
              yield* assertCurrent();
              const json = yield* decodeJson(result).pipe(
                Effect.mapError(
                  () => new FeatureGenerationError({ code: "invalid-output", retryable: false }),
                ),
              );
              const value = yield* Schema.decodeEffect(output)(json).pipe(
                Effect.mapError(
                  () => new FeatureGenerationError({ code: "invalid-output", retryable: false }),
                ),
              );
              yield* assertCurrent();
              return value;
            }),
          ),
          Effect.annotateLogs({
            featurePluginId: binding.claim.pluginId,
            featureDomainId: binding.claim.domainId,
            featureGenerationPurpose: input.purpose ?? "feature",
          }),
          Effect.timeoutOrElse({
            duration: input.timeoutMs ?? 30_000,
            orElse: () =>
              Effect.fail(
                new FeatureGenerationError({ code: "deadline", retryable: route === "generator" }),
              ),
          }),
        );
        yield* assertCurrent();
        const result = yield* Effect.acquireUseRelease(
          Effect.forkIn(execution, scope),
          Fiber.join,
          Fiber.interrupt,
        );
        yield* assertCurrent();
        return result;
      });

      return FeatureGeneration.of({
        generate: Effect.fn("FeatureGeneration.generate")(
          <Output>(request: FeatureGenerationRequest<Output>) => dispatch(request, "generator"),
        ),
        ...(Option.isSome(providers) && {
          provider: {
            models: Effect.gen(function* () {
              yield* assertCurrent();
              const models = yield* providers.value.models(projectId);
              yield* assertCurrent();
              return models;
            }),
            generate: <Output>(request: FeatureProviderRequest<Output>) => {
              if (
                Object.keys(request).some(
                  (key) =>
                    !["modelSelection", "prompt", "output", "purpose", "timeoutMs"].includes(key),
                )
              )
                return Effect.fail(
                  new FeatureGenerationError({ code: "unsupported", retryable: false }),
                );
              const { revision, ...modelSelection } = { ...request.modelSelection };
              return dispatch(
                {
                  ...request,
                  modelSelection,
                  policy: { tools: "none", history: "isolated", workspace: "none" },
                },
                { revision },
              );
            },
          },
        }),
        capabilities: Effect.fn("GenerationPort.capabilities")(function* (selection) {
          const decoded = yield* decodeModelSelection(selection).pipe(
            Effect.mapError(
              () => new FeatureGenerationError({ code: "invalid-input", retryable: false }),
            ),
          );
          yield* assertCurrent();
          const runner = yield* generators.runner(decoded.instanceId);
          if (Object.keys(decoded.options ?? {}).length !== 0 || runner === undefined)
            return yield* new FeatureGenerationError({ code: "unsupported", retryable: false });
          yield* assertCurrent();
          return runner.featureInstructions
            ? Object.freeze({
                ...supported,
                userInstructions: Object.freeze(["none", "inherit"] as const),
              })
            : supported;
        }),
      });
    }),
  });
});

export const layer = Layer.effect(GenerationPort, make);
