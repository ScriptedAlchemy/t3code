import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderOptionSelections } from "@t3tools/contracts/model";
import { PluginOperationJson } from "@t3tools/contracts/plugins";
import {
  resolvePluginGeneration,
  resolveProjectProviderInstanceEnabled,
  textGeneratorForSelection,
  type ServerSettings as Settings,
} from "@t3tools/contracts/settings";
import {
  FEATURE_GENERATION_TASK_MAX_TIMEOUT_MS,
  FEATURE_TASK_MAX_TIMEOUT_MS,
  featureGenerationMaxTimeoutMs,
  type FeatureTaskClaim,
  type FeatureTaskDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  type FeatureGeneration,
  FeatureGenerationError,
  FeatureGenerationPolicy,
  FeatureProviderSelection,
  type FeatureGenerationCapabilities,
  type FeatureGenerationRequest,
  type FeatureProviderRequest,
} from "@t3tools/plugin-api/feature-generation";
import * as Context from "effect/Context";
import { canReplayPrompt } from "@t3tools/provider-core/server/conversationEvidence";
import type { WorkspaceAccess } from "./FeatureProjectRepositories.ts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FeatureProviderDispatches from "../textGeneration/FeatureProviderDispatches.ts";
import * as FeatureProviders from "../textGeneration/FeatureProviders.ts";
import { GENERATE_TIMEOUT } from "../textGeneration/textGeneratorDrivers.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GenerationWorkspace from "./GenerationWorkspace.ts";

export interface GenerationTaskBinding {
  readonly claim: FeatureTaskClaim;
  /** The task's declared timing, which bounds how long one of its requests may wait. */
  readonly task?: Pick<FeatureTaskDeclaration, "resourceClass" | "lane" | "timeoutMs">;
  readonly workspaceAccess?: WorkspaceAccess;
  readonly isCurrent: () => boolean;
  readonly admitted: Effect.Effect<boolean>;
  readonly sourcesCurrent?: (phase: "dispatch" | "delivery") => Effect.Effect<boolean>;
  readonly sourcesChanged?: Deferred.Deferred<void>;
  /** The user's settings refused a call, so another attempt at this task would be refused too. */
  readonly onRefused?: () => void;
  /** A decoded answer whose input did not include the host's live thread history. */
  readonly onDelivered?: () => void;
}

const DispatchAdmission = Context.Reference<
  Effect.Effect<void, FeatureGenerationError> | undefined
>("t3/plugins/GenerationPort/DispatchAdmission", { defaultValue: () => undefined });

const withDispatchAdmission: FeatureGeneration["Service"]["withDispatchAdmission"] = (
  check,
  operation,
) =>
  Effect.contextWith((context: Context.Context<never>) =>
    // The plugin must not inherit the transport's credentials, HTTP client or usage reporter.
    Effect.provideService(operation, DispatchAdmission, Effect.setContext(check, context)),
  );

const maxOutputTokens = 16_384;
const maxPromptBytes = 65_536;
const defaultOutputTokens = 4_096;
const maxWorkspaceFiles = 4;
const historyMessages = 24;
const historyMessageChars = 4_096;
const maxSelectionTokens = 96;

const Request = Schema.Struct({
  prompt: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32_768)),
  purpose: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128))),
  timeoutMs: Schema.optionalKey(
    // The widest any task allows; each request is then held to its own task's limit.
    Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: FEATURE_GENERATION_TASK_MAX_TIMEOUT_MS }),
    ),
  ),
  output: Schema.Unknown,
});
const GeneratorSelection = Schema.Struct({
  instanceId: FeatureProviderSelection.fields.instanceId,
  model: FeatureProviderSelection.fields.model,
  options: Schema.optionalKey(ProviderOptionSelections),
});
const decodeProviderRequest = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...Request.fields,
    modelSelection: Schema.Struct({
      ...FeatureProviderSelection.fields,
      revision: Schema.optionalKey(FeatureProviderSelection.fields.revision),
    }),
  }),
  { onExcessProperty: "error" },
);
const decodeGeneratorRequest = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...Request.fields,
    modelSelection: GeneratorSelection,
    policy: FeatureGenerationPolicy,
    workspaceFiles: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512))).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(maxWorkspaceFiles),
      ),
    ),
    maxOutputTokens: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxOutputTokens })),
    ),
  }),
  { onExcessProperty: "error" },
);
const decodeGeneratorSelection = Schema.decodeUnknownEffect(GeneratorSelection, {
  onExcessProperty: "error",
});
const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);
const isFeatureGenerationError = Schema.is(FeatureGenerationError);
const encodeSchemaDocument = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const boundedPrompt = new TextEncoder();
const promptBytes = (prompt: string) => boundedPrompt.encode(prompt).byteLength;
const WorkspaceFileSelection = Schema.Struct({
  readWorkspaceFiles: Schema.Array(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxWorkspaceFiles - 1 })),
  ).check(Schema.isMaxLength(maxWorkspaceFiles)),
});
const encodeJsonLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const generatorCapabilities = (
  maxTimeoutMs: number,
  instructions: boolean,
): FeatureGenerationCapabilities =>
  Object.freeze({
    tools: Object.freeze(["none", "read-only"] as const),
    history: Object.freeze(["isolated", "thread"] as const),
    workspace: Object.freeze(["none", "read-only"] as const),
    userInstructions: Object.freeze(
      instructions ? (["none", "inherit"] as const) : (["none"] as const),
    ),
    maxOutputTokens,
    maxTimeoutMs,
    maxPromptBytes,
  });
/** A configured generator's own driver ends a request at this, whatever its task allows. */
const generatorTimeoutMs = Duration.toMillis(Duration.fromInputUnsafe(GENERATE_TIMEOUT));

export class GenerationPort extends Context.Service<
  GenerationPort,
  {
    readonly forTask: (
      binding: GenerationTaskBinding,
    ) => Effect.Effect<FeatureGeneration["Service"], never, Scope.Scope>;
  }
>()("t3/plugins/GenerationPort") {}

const invalidInput = () => new FeatureGenerationError({ code: "invalid-input", retryable: false });
const invalidOutput = () =>
  new FeatureGenerationError({ code: "invalid-output", retryable: false });
const unsupported = () => new FeatureGenerationError({ code: "unsupported", retryable: false });
const stale = () => new FeatureGenerationError({ code: "stale", retryable: false });
const internal = () => new FeatureGenerationError({ code: "internal", retryable: false });
const generationError = (error: FeatureGenerationError | TextGenerationError) =>
  error._tag === "FeatureGenerationError"
    ? error
    : isFeatureGenerationError(error.cause)
      ? error.cause
      : new FeatureGenerationError({
          code: error.kind !== undefined ? "invalid-output" : "provider",
          retryable: false,
        });

const generationAdmissionError = (cause: FeatureGenerationError) =>
  new TextGenerationError({
    operation: "generateFeature",
    detail: "The generation task is no longer current.",
    cause,
  });

const formatPrompt = Effect.fn("GenerationPort.formatPrompt")(function* (
  prompt: string,
  output: Schema.Codec<unknown, unknown>,
) {
  if (!Schema.isSchema(output)) return yield* invalidInput();
  const schemaDocument = yield* Effect.try({
    try: () => {
      const document = Schema.toJsonSchemaDocument(Schema.toEncoded(output), {
        onExcessProperty: "error",
      });
      return {
        ...document.schema,
        ...(document.definitions ? { $defs: document.definitions } : {}),
      };
    },
    catch: invalidInput,
  });
  const schema = yield* encodeSchemaDocument(schemaDocument).pipe(Effect.mapError(invalidInput));
  const complete = prompt + "\n\nReturn only JSON matching this schema:\n" + schema;
  if (boundedPrompt.encode(complete).byteLength > maxPromptBytes) return yield* invalidInput();
  return complete;
});

const make = Effect.gen(function* () {
  const providers = yield* FeatureProviders.FeatureProviders;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const generators = yield* TextGenerators.TextGenerators;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const dispatches = yield* FeatureProviderDispatches.make;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const vcs = yield* VcsProcess.VcsProcess;
  const sql = yield* SqlClient.SqlClient;

  return GenerationPort.of({
    forTask: Effect.fn("GenerationPort.forTask")(function* ({
      claim,
      task,
      workspaceAccess,
      isCurrent: taskCurrent,
      admitted,
      sourcesCurrent,
      sourcesChanged,
      onRefused,
      onDelivered,
    }) {
      const scope = yield* Effect.scope;
      const fence = EffectOutbox.taskClaimFence(claim);
      // One request waits at most as long as its task may run; 30 seconds when the task says no more.
      const maxTimeoutMs = task ? featureGenerationMaxTimeoutMs(task) : FEATURE_TASK_MAX_TIMEOUT_MS;
      const maxGeneratorTimeoutMs = Math.min(maxTimeoutMs, generatorTimeoutMs);
      const closed = yield* Deferred.make<void>();
      yield* Scope.addFinalizer(scope, Deferred.succeed(closed, undefined));
      const isCurrent = () =>
        !Deferred.isDoneUnsafe(closed) &&
        taskCurrent() &&
        (!sourcesChanged || !Deferred.isDoneUnsafe(sourcesChanged));
      const sourceChanges = sourcesChanged
        ? [Deferred.await(sourcesChanged).pipe(Effect.andThen(Effect.fail(stale())))]
        : [];

      const lookup = Effect.fnUntraced(function* <A>(
        read: Effect.Effect<{ value: A; current: () => boolean }, FeatureGenerationError>,
      ) {
        const result = yield* Effect.raceAllFirst([
          read,
          Deferred.await(closed).pipe(Effect.andThen(Effect.fail(stale()))),
          ...sourceChanges,
        ]);
        // The race can yield after the last claim check.
        if (!isCurrent() || !result.current()) return yield* stale();
        return result.value;
      });

      const assertCurrent = Effect.fn("GenerationPort.assertCurrent")(function* () {
        if (!isCurrent()) {
          return yield* new FeatureGenerationError({ code: "stale", retryable: false });
        }
        const current = yield* outbox.isClaimCurrent(fence).pipe(
          Effect.tapError((error) =>
            Effect.logError("Could not verify feature generation claim.", {
              operation: error.operation,
            }),
          ),
          Effect.mapError(() => new FeatureGenerationError({ code: "internal", retryable: true })),
        );
        if (!current || !(yield* admitted) || !isCurrent()) {
          return yield* new FeatureGenerationError({ code: "stale", retryable: false });
        }
      });

      const checkSources = Effect.fn("GenerationPort.checkSources")(function* (
        phase: "dispatch" | "delivery",
      ) {
        if (sourcesCurrent && !(yield* sourcesCurrent(phase))) {
          return yield* new FeatureGenerationError({ code: "stale", retryable: false });
        }
      });
      const beforeDispatch = Effect.gen(function* () {
        yield* checkSources("dispatch");
        // Before the plugin's check: it may record the call as sent, so a later refusal would
        // look like a charge.
        yield* dispatches.admit(claim.pluginId);
        const check = yield* DispatchAdmission;
        if (check) yield* check;
      });
      // Evidence reads and the ledger may suspend while the user withdraws consent or cancels.
      const stillAllowed = Effect.suspend(() =>
        checkSources("dispatch").pipe(Effect.andThen(assertCurrent())),
      );

      const { projectId, threadId } = claim.scope;
      // One read snapshot keeps the workspace and the history revision from disagreeing.
      const readSource = (withHistoryRevision: boolean) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const project = yield* projects.get(projectId).pipe(Effect.mapError(internal));
              const thread = yield* projections
                .getThreadShell(threadId)
                .pipe(Effect.mapError(internal));
              if (
                Option.isNone(project) ||
                thread === null ||
                thread.projectId !== projectId ||
                thread.deletedAt !== null
              ) {
                return yield* stale();
              }
              return {
                updatedAt: thread.updatedAt,
                cwd: thread.worktreePath ?? project.value.workspaceRoot,
                worktreePath: thread.worktreePath,
                historyRevision: withHistoryRevision
                  ? yield* projections.getTimelineRevision(threadId).pipe(Effect.mapError(internal))
                  : undefined,
              };
            }),
          )
          .pipe(
            NodeSqliteClient.readOnly,
            Effect.catchTags({ SqlError: () => Effect.fail(internal()) }),
          );
      type Source = Effect.Success<ReturnType<typeof readSource>>;
      const sourceUnchanged = Effect.fn("GenerationPort.sourceUnchanged")(function* (
        before: Source,
        history: FeatureGenerationPolicy["history"],
        historyRevision: number | undefined,
      ) {
        const after = yield* readSource(historyRevision !== undefined);
        if (
          after.cwd !== before.cwd ||
          (history === "thread" && !Equal.equals(after.updatedAt, before.updatedAt)) ||
          after.historyRevision !== historyRevision
        ) {
          return yield* stale();
        }
      });
      const readHistory = Effect.fn("GenerationPort.readHistory")(function* (budget: number) {
        const page = yield* projections.getTimelinePage(threadId, {
          view: "messages",
          beforePosition: Number.POSITIVE_INFINITY,
          limit: historyMessages,
        });
        const header = "\n\nRecent thread messages (JSON lines):\n";
        let size = promptBytes(header);
        const lines: string[] = [];
        for (const { item } of page.items.toReversed()) {
          if (item.type !== "user_message" && item.type !== "assistant_message") continue;
          if (item.type === "user_message" && !canReplayPrompt(item)) continue;
          if (item.textOmitted || (item.type === "assistant_message" && item.streaming)) continue;
          const role = item.type === "user_message" ? "user" : "assistant";
          const line = yield* encodeJsonLine({
            role,
            text: item.text.slice(-historyMessageChars),
          });
          size += promptBytes(line) + 1;
          if (size > budget) break;
          lines.push(line);
        }
        return lines.length === 0 ? "" : header + lines.toReversed().join("\n");
      }, Effect.mapError(internal));
      const readHistoryRevision = Effect.suspend(() =>
        projections.getTimelineRevision(threadId),
      ).pipe(Effect.mapError(internal));

      const execute = Effect.fn("GenerationPort.execute")(
        function* <Output>(
          selectRoute: (settings: Settings) => unknown,
          generate: (
            retainCheck: FeatureProviders.RetainDeliveryCheck,
            current: () => boolean,
          ) => Effect.Effect<unknown, FeatureGenerationError | TextGenerationError>,
          output: Schema.Codec<Output, unknown>,
          timeoutMs: number,
          usesThreadHistory: boolean,
        ) {
          // A project override can disappear and return while admission or discovery waits.
          // Until a cold settings read finishes, a concurrent publication cannot be verified.
          let matchesRoute: ((settings: Settings) => boolean) | undefined;
          let verify: Effect.Effect<void, FeatureGenerationError> = Effect.void;
          const withdrawal = (snapshot: Settings) => {
            if (
              snapshot.pausePluginGeneration ||
              !resolvePluginGeneration(snapshot, claim.pluginId).enabled
            ) {
              return new FeatureGenerationError({ code: "background-off", retryable: false });
            }
            return matchesRoute?.(snapshot) ? undefined : stale();
          };
          const pinRoute = (initial: Settings | undefined) => {
            if (!initial) return;
            const selected = selectRoute(initial);
            matchesRoute = (settings) => Equal.equals(selectRoute(settings), selected);
            return withdrawal(initial);
          };
          const initialRefusal = pinRoute(settingsService.currentSettings?.());
          const withdrawn = yield* settingsService.watchForWithdrawal(withdrawal);
          const deliveryScope = yield* Effect.scope;
          const current = () => isCurrent() && !Deferred.isDoneUnsafe(withdrawn);
          const run = Effect.gen(function* () {
            const refusal = matchesRoute
              ? initialRefusal
              : pinRoute(yield* settingsService.getSettings.pipe(Effect.mapError(internal)));
            yield* assertCurrent();
            if (refusal) return yield* refusal;
            if (Deferred.isDoneUnsafe(withdrawn)) return yield* Deferred.await(withdrawn);
            const received = yield* generate((matches, check, watch) => {
              matchesRoute = matches;
              verify = check;
              // Keep the observer through final validation and the join, beyond the driver scope.
              return watch
                ? Scope.provide(
                    watch(() => Deferred.doneUnsafe(withdrawn, Effect.fail(stale()))),
                    deliveryScope,
                  )
                : Effect.void;
            }, current).pipe(Effect.mapError(generationError));
            yield* assertCurrent();
            yield* checkSources("delivery");
            const json = yield* decodeJson(received).pipe(Effect.mapError(invalidOutput));
            const value = yield* Schema.decodeEffect(output, { onExcessProperty: "error" })(
              json,
            ).pipe(Effect.mapError(invalidOutput));
            yield* verify;
            yield* assertCurrent();
            yield* checkSources("delivery");
            return value;
          });
          const request = Effect.raceAllFirst([
            run,
            Deferred.await(withdrawn),
            ...sourceChanges,
          ]).pipe(
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: () => new FeatureGenerationError({ code: "deadline", retryable: false }),
            }),
            Effect.catch((error) =>
              Effect.flatMap(dispatches.nothingSent(claim), (notSent) =>
                Effect.fail(
                  notSent
                    ? new FeatureGenerationError({
                        code: error.code,
                        retryable: error.retryable,
                        notSent,
                      })
                    : error,
                ),
              ),
            ),
          );
          const value = yield* Effect.acquireUseRelease(
            Effect.forkIn(request, scope),
            Fiber.join,
            Fiber.interrupt,
          );
          // Both claim verification and joining the request can yield after route validation.
          if (Deferred.isDoneUnsafe(withdrawn)) return yield* Deferred.await(withdrawn);
          if (!isCurrent()) return yield* stale();
          if (settingsService.currentSettings) {
            const live = settingsService.currentSettings();
            if (!live) return yield* stale();
            const error = withdrawal(live);
            if (error) return yield* error;
          }
          if (!usesThreadHistory) onDelivered?.();
          return value;
        },
        Effect.scoped,
        Effect.catchIf(
          ({ code }) => code === "background-off" || code === "daily-limit",
          (error) => {
            // Withdrawal can interrupt a pending claim check. A revoked task must not
            // turn a settings change into a permanent refusal in the worker.
            if (!isCurrent()) {
              return Effect.fail(
                new FeatureGenerationError({
                  code: "stale",
                  retryable: false,
                  ...(error.notSent && { notSent: error.notSent }),
                }),
              );
            }
            onRefused?.();
            return Effect.fail(error);
          },
        ),
      );

      return {
        withDispatchAdmission,
        provider: {
          models: Effect.gen(function* () {
            yield* assertCurrent();
            const choices = yield* providers.models(projectId);
            yield* assertCurrent();
            let currentOffers = () => latest;
            const latest = yield* providers.models(projectId, (current) => {
              currentOffers = current;
            });
            yield* assertCurrent();
            // An adapter without a synchronous snapshot may have changed across the claim check.
            const revisions = new Set(choices.map(({ revision }) => revision));
            return {
              value: () => {
                const current = currentOffers().filter(({ revision }) => revisions.has(revision));
                return choices.length && !current.length
                  ? Effect.fail(stale())
                  : Effect.succeed(current);
              },
              current: () => true,
            };
          }).pipe(
            lookup,
            Effect.flatMap((current) => current()),
          ),
          generate: Effect.fn("FeatureGeneration.provider.generate")(function* <Output>(
            request: FeatureProviderRequest<Output>,
          ) {
            const input = yield* decodeProviderRequest(request).pipe(Effect.mapError(invalidInput));
            if ((input.timeoutMs ?? 0) > maxTimeoutMs) return yield* invalidInput();
            const prompt = yield* formatPrompt(input.prompt, request.output);
            const { revision, ...modelSelection } = input.modelSelection;
            return yield* execute(
              (settings) => ({
                enabled: resolveProjectProviderInstanceEnabled(
                  settings,
                  projectId,
                  modelSelection.instanceId,
                ),
                route: FeatureProviders.savedRoute(settings, modelSelection.instanceId),
              }),
              (retainCheck, current) =>
                providers.generate(
                  {
                    claim,
                    modelSelection,
                    revision,
                    prompt,
                    outputSchema: Schema.toEncoded(request.output),
                    assertCurrent,
                    isCurrent: current,
                    beforeDispatch,
                    stillAllowed,
                  },
                  retainCheck,
                ),
              request.output,
              input.timeoutMs ?? maxTimeoutMs,
              false,
            );
          }),
        },
        capabilities: Effect.fn("FeatureGeneration.capabilities")(function* (selection) {
          const selected = yield* decodeGeneratorSelection(selection).pipe(
            Effect.mapError(invalidInput),
          );
          yield* assertCurrent();
          const runner =
            Object.keys(selected.options ?? {}).length === 0
              ? yield* generators.featureRunner(selected.instanceId)
              : undefined;
          if (runner === undefined) return yield* unsupported();
          yield* assertCurrent();
          yield* runner.checkConfig.pipe(Effect.mapError(stale));
          yield* assertCurrent();
          return {
            value: generatorCapabilities(
              maxGeneratorTimeoutMs,
              runner.featureInstructions !== undefined,
            ),
            current: () => runner.isConfigCurrent?.() !== false,
          };
        }, lookup),
        generate: Effect.fn("FeatureGeneration.generate")(function* <Output>(
          request: FeatureGenerationRequest<Output>,
        ) {
          const input = yield* decodeGeneratorRequest(request).pipe(Effect.mapError(invalidInput));
          if ((input.timeoutMs ?? 0) > maxGeneratorTimeoutMs) return yield* invalidInput();
          const { modelSelection, policy, workspaceFiles } = input;
          const outputTokens = input.maxOutputTokens ?? defaultOutputTokens;
          if (
            Object.keys(modelSelection.options ?? {}).length !== 0 ||
            (policy.tools === "read-only" && policy.workspace !== "read-only")
          ) {
            return yield* unsupported();
          }
          if (
            (policy.workspace === "read-only") !== (workspaceFiles !== undefined) ||
            (policy.tools === "read-only" && outputTokens < 2)
          ) {
            return yield* invalidInput();
          }
          const route = {
            instanceId: modelSelection.instanceId,
            model: modelSelection.model,
            revision: "configured-http",
          };
          const operation = Effect.fnUntraced(function* (
            retainCheck: FeatureProviders.RetainDeliveryCheck,
            current: () => boolean,
          ) {
            let source: Source | undefined;
            let grant: Effect.Success<ReturnType<WorkspaceAccess>> | undefined;
            let historyRevision: number | undefined;
            const runner = yield* generators.featureRunner(modelSelection.instanceId);
            if (runner === undefined) return yield* unsupported();
            const checkConfig = runner.checkConfig.pipe(Effect.mapError(stale));
            yield* retainCheck(runner.matchesConfig, checkConfig);
            const checks = Effect.gen(function* () {
              yield* checkConfig;
              yield* assertCurrent();
              yield* beforeDispatch;
            });
            const recheck = Effect.gen(function* () {
              yield* stillAllowed;
              yield* checkConfig;
              if (source !== undefined)
                yield* sourceUnchanged(source, policy.history, historyRevision);
              if (grant) {
                yield* grant.verify.pipe(Effect.mapError(stale));
                yield* assertCurrent();
              }
            });
            const dispatch = yield* dispatches.open(claim, route, assertCurrent());
            const send = <S extends Schema.Top>(
              prompt: string,
              outputSchema: S,
              maxOutputTokens: number,
              step?: FeatureProviderDispatches.DispatchStep,
            ) =>
              dispatch(
                (gate, isDispatchCurrent) =>
                  runner({
                    isDispatchCurrent,
                    operation: "generateFeature",
                    cwd: "",
                    modelSelection,
                    prompt,
                    outputSchema,
                    maxOutputTokens,
                    beforeDispatch: gate(
                      checks,
                      recheck,
                      undefined,
                      (settings) => current() && runner.matchesConfig(settings),
                    ).pipe(Effect.mapError(generationAdmissionError)),
                  }).pipe(
                    Effect.mapError((error) =>
                      !isFeatureGenerationError(error.cause) && runner.isConfigCurrent?.() === false
                        ? generationAdmissionError(stale())
                        : error,
                    ),
                  ),
                step,
              );

            let taskPrompt = input.prompt;
            if (policy.userInstructions === "inherit") {
              if (runner.featureInstructions === undefined) return yield* unsupported();
              taskPrompt = `User instructions for this generator:\n${runner.featureInstructions}\n\n${taskPrompt}`;
            }
            let prompt = yield* formatPrompt(taskPrompt, request.output);
            let answerTokens = outputTokens;
            if (policy.history === "thread" || workspaceFiles !== undefined) {
              source = yield* readSource(false);
            }
            if (source !== undefined && workspaceFiles !== undefined) {
              if (workspaceAccess) {
                grant = yield* workspaceAccess(projectId, source.worktreePath).pipe(
                  Effect.mapError(stale),
                );
                if (!grant.checkout) return yield* stale();
              }
              let files = workspaceFiles;
              if (policy.tools === "read-only") {
                const selectionPrompt =
                  taskPrompt +
                  '\n\nSelect the workspace files this task needs. Return only JSON of the form {"readWorkspaceFiles":[0]}, using zero-based indices into this list, or [] to read none. File paths (JSON):\n' +
                  (yield* encodeJsonLine(files).pipe(Effect.mapError(internal)));
                if (promptBytes(selectionPrompt) > maxPromptBytes) return yield* invalidInput();
                const selectionTokens = Math.min(maxSelectionTokens, Math.floor(outputTokens / 2));
                answerTokens -= selectionTokens;
                const selection = yield* send(
                  selectionPrompt,
                  WorkspaceFileSelection,
                  selectionTokens,
                  "workspace-file-selection",
                );
                if (selection.readWorkspaceFiles.some((index) => index >= files.length)) {
                  return yield* invalidOutput();
                }
                yield* checkConfig;
                files = Array.from(new Set(selection.readWorkspaceFiles), (index) => files[index]!);
              }
              if (files.length > 0) {
                prompt += yield* GenerationWorkspace.readFiles(
                  vcs,
                  source.cwd,
                  files,
                  assertCurrent,
                  grant?.checkout,
                );
                if (grant) yield* grant.verify.pipe(Effect.mapError(stale));
                if (promptBytes(prompt) > maxPromptBytes) return yield* invalidInput();
              }
            }
            if (policy.history === "thread") {
              // Sample first so a commit between these reads also invalidates admission.
              historyRevision = yield* readHistoryRevision;
              prompt += yield* readHistory(maxPromptBytes - promptBytes(prompt));
            }
            const result = yield* send(prompt, PluginOperationJson, answerTokens);
            if (grant) yield* grant.verify.pipe(Effect.mapError(stale));
            yield* assertCurrent();
            return result;
          }, Effect.scoped);
          return yield* execute(
            (settings) => textGeneratorForSelection(settings, modelSelection.instanceId),
            operation,
            request.output,
            input.timeoutMs ?? maxGeneratorTimeoutMs,
            policy.history === "thread",
          );
        }),
      } satisfies FeatureGeneration["Service"];
    }),
  });
});

export const layer = Layer.effect(GenerationPort, make);
