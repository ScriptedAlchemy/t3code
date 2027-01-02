import { claudeAliasOverrideEnv, compileClaudeModelSelection } from "../claudeModelOptions.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { TextGenerationError } from "@t3tools/contracts/git";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { stableStringify } from "@t3tools/shared/relaySigning";
import { deepMerge } from "@t3tools/shared/Struct";

import { FEATURE_GENERATION_TASK_MAX_TIMEOUT_MS } from "@t3tools/plugin-api/feature-domain";
import type { FeatureGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import {
  normalizeCliError,
  toJsonSchemaObject,
} from "@t3tools/provider-core/server/textGenerationUtils";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  getClaudeCatalogModelCapabilities,
  normalizeClaudeCatalogEffort,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogEffort,
  resolveClaudeModelSlug,
  scopeClaudeModelCatalog,
} from "../provider/ClaudeModelCatalog.ts";
import {
  claudePrivateSettings,
  hasClaudeManagedMcpConfig,
  makeClaudeEnvironment,
} from "../provider/Drivers/ClaudeHome.ts";
import {
  CLAUDE_PINNED_ROUTE_ENV,
  claudeRouteConflict,
  customClaudeApiEndpointHost,
  readClaudeUserSettings,
  readClaudeLaunchArgSettings,
} from "../provider/Drivers/ClaudeSkills.ts";
import { normalizeClaudeTurnTokenUsage } from "../provider/ClaudeTurnTokenUsage.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";

const CLAUDE_TIMEOUT_MS = 180_000;
// The caller owns replay and consent for a paid feature request. A dropped response
// must not retry the request or silently turn it into a different model's work.
const CLAUDE_FEATURE_ENV = {
  CLAUDE_CODE_MAX_RETRIES: "0",
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES: "0",
  CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
};
/** `--tools` takes bare names; patterns go in the allow list. */
const CLAUDE_INVESTIGATION_TOOLS = "Read,Grep,Glob,Bash";
/** In dontAsk mode every call outside this list, Bash included, is refused; investigationSettings keeps settings from adding to it. */
const CLAUDE_INVESTIGATION_ALLOWED = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
].join(",");
// Denies override allows; block git --output/-o because allowed trailing args can otherwise write anywhere.
const CLAUDE_INVESTIGATION_DENIED = ["Bash(git * --output*)", "Bash(git * -o *)"].join(",");

/**
 * Settings for an investigation, which runs with `--setting-sources ""`: the user's settings file
 * and the launch argument's settings as Claude Code would merge them, keeping from `permissions`
 * only the deny rules. Allow rules, extra directories and a default mode would approve calls
 * beyond the investigation's own list.
 */
function investigationSettings(
  userSettings: Record<string, unknown> | undefined,
  launchArgSettings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const { permissions: _, ...settings } = deepMerge(userSettings ?? {}, launchArgSettings ?? {});
  const deny = [userSettings, launchArgSettings].flatMap((source) => {
    const permissions = source?.permissions;
    return Predicate.isObject(permissions) && Array.isArray(permissions.deny)
      ? permissions.deny
      : [];
  });
  return deny.length > 0 ? { ...settings, permissions: { deny: [...new Set(deny)] } } : settings;
}

const NO_SESSION_PERSISTENCE = "--no-session-persistence";
// Source-only generation runs without the user's or checkout's customizations.
const ISOLATED_OPERATIONS: ReadonlySet<TextGenerationOperations.Operation> = new Set([
  "generateModelEvaluation",
  "generateFeature",
]);
// Claude Code before 2.0.63 exits with this on stderr; those runs retry without the flag.
const NO_SESSION_PERSISTENCE_REJECTED = `error: unknown option '${NO_SESSION_PERSISTENCE}'`;
// Only a rejection of images as such marks a model text-only, not a size or count limit.
const IMAGES_UNSUPPORTED =
  /image[^\n]*(?:not support|unsupported)|(?:not support|unsupported)[^\n]*image/i;

const ClaudeResultStatus = {
  subtype: Schema.optionalKey(Schema.String),
  is_error: Schema.optionalKey(Schema.Boolean),
};
const ClaudeOutputEnvelope = Schema.Struct({
  structured_output: Schema.Unknown,
  ...ClaudeResultStatus,
});
const ClaudeOutputMessage = Schema.Struct({
  type: Schema.String,
  structured_output: Schema.optionalKey(Schema.Unknown),
  ...ClaudeResultStatus,
});
const isClaudeOutputEnvelope = Schema.is(ClaudeOutputEnvelope);

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeOutput = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([ClaudeOutputEnvelope, Schema.Array(ClaudeOutputMessage)])),
);

// Only `success` results carry `result`; error subtypes such as
// error_max_structured_output_retries report through `errors` instead.
const ClaudeErrorResult = Schema.Struct({
  is_error: Schema.Literal(true),
  subtype: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.String),
  errors: Schema.optionalKey(Schema.Array(Schema.String)),
});
const isClaudeErrorResult = Schema.is(ClaudeErrorResult);
const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isClaudeResult = Schema.is(
  Schema.Struct({
    type: Schema.Literal("result"),
    subtype: Schema.String,
    is_error: Schema.optionalKey(Schema.Boolean),
    usage: Schema.optionalKey(Schema.Unknown),
  }),
);

// Claude reports JSON errors on stdout; stderr may contain only wrapper notices.
function claudeErrorResults(stdout: string) {
  const output = Option.getOrUndefined(decodeJsonOption(stdout));
  const messages: ReadonlyArray<unknown> = Array.isArray(output) ? output : [output];
  return messages.filter(isClaudeErrorResult);
}

function claudeErrorDetail(results: ReadonlyArray<typeof ClaudeErrorResult.Type>) {
  return results
    .map((message) =>
      (
        message.result ??
        // error_during_execution mixes CLI telemetry into the list.
        message.errors?.filter((error) => !error.startsWith("[ede_diagnostic]")).join("\n") ??
        ""
      ).trim(),
    )
    .findLast((result) => result.length > 0);
}

export const makeClaudeTextGeneration = Effect.fn("makeClaudeTextGeneration")(function* (
  claudeSettings: ClaudeSettings,
  environment?: NodeJS.ProcessEnv,
  modelCatalog: Effect.Effect<ClaudeModelCatalog> = Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
  routeModelCatalog: (
    catalog: ClaudeModelCatalog,
    cwd: string,
  ) => Effect.Effect<ClaudeModelCatalog> = Effect.succeed,
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const hasPinnedRoute =
    claudeEnvironment.T3CODE_CLAUDE_PIN_ROUTE === "1" &&
    customClaudeApiEndpointHost(claudeEnvironment.ANTHROPIC_BASE_URL) !== undefined &&
    !claudeEnvironment.CLAUDE_CODE_OAUTH_TOKEN?.trim() &&
    ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].every(
      (name) => !claudeEnvironment[name] || claudeEnvironment[name] === "0",
    ) &&
    Boolean(
      claudeEnvironment.ANTHROPIC_AUTH_TOKEN?.trim() || claudeEnvironment.ANTHROPIC_API_KEY?.trim(),
    );
  const scopedModelCatalog = modelCatalog.pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, claudeSettings.customModels)),
  );
  // Models that failed with images and then succeeded without them; later runs skip the image attempt.
  const textOnlyModels = new Set<string>();

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("claude", operation, cause, "Failed to collect process output"),
      ),
    );

  const encodeJsonForOperation = (
    operation: TextGenerationOperations.Operation,
    value: unknown,
    detail: string,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail,
            cause,
          }),
      ),
    );

  const readImageBlocks = Effect.fn("readImageBlocks")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
  ) {
    const blocks: Array<{
      type: "image";
      source: { type: "base64"; media_type: string; data: string };
    }> = [];
    for (const attachment of attachments ?? []) {
      if (attachment.type !== "image") continue;
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      if (!attachmentPath) continue;
      const bytes = yield* fileSystem
        .readFile(attachmentPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (!bytes) continue;
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
          data: Buffer.from(bytes).toString("base64"),
        },
      });
    }
    return blocks;
  });

  const runClaudeJson = Effect.fn("runClaudeJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchema: outputSchemaJson,
    beforeDispatch,
    isDispatchCurrent,
    modelSelection,
    investigate,
    attachments,
  }: TextGenerationOperations.Request<S, TextGenerationOperations.Operation>): Effect.fn.Return<
    S["Type"],
    TextGenerationError,
    S["DecodingServices"] | Scope.Scope
  > {
    const isolated = ISOLATED_OPERATIONS.has(operation);
    // A feature call runs in the host's empty directory and fails rather than save a session.
    const feature = operation === "generateFeature";
    const reportUsage = yield* TextGenerationOperations.ReportUsage;
    // One fixed folder: Claude Code keeps a ~/.claude/projects entry for every cwd it runs in.
    const titleDirectory = path.join(serverConfig.providerStatusCacheDir, "claude-title");
    const workingDirectory =
      !feature && (operation === "generateThreadTitle" || isolated)
        ? yield* fileSystem.makeDirectory(titleDirectory, { recursive: true }).pipe(
            Effect.as(titleDirectory),
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to create title directory"),
            ),
          )
        : cwd;
    const catalog = yield* routeModelCatalog(yield* scopedModelCatalog, workingDirectory);
    if (
      catalog.exactIds &&
      !catalog.models.some(({ model }) => model.slug === modelSelection.model)
    ) {
      return yield* new TextGenerationError({
        operation,
        detail: "Choose a model from the prepared provider catalog.",
      });
    }
    const resolvedModelSelection = {
      ...modelSelection,
      model: resolveClaudeModelSlug(catalog, modelSelection.model),
    };
    const jsonSchemaStr = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
      "Failed to encode structured output schema.",
    );
    const caps = getClaudeCatalogModelCapabilities(catalog, resolvedModelSelection.model);
    const descriptors = getProviderOptionDescriptors({
      caps,
      selections: resolvedModelSelection.options,
    });
    const findDescriptor = (id: string) => descriptors.find((descriptor) => descriptor.id === id);
    const rawEffortSelection = getModelSelectionStringOptionValue(resolvedModelSelection, "effort");
    const resolvedEffort = resolveClaudeCatalogEffort(
      catalog,
      resolvedModelSelection.model,
      rawEffortSelection,
    );
    const cliEffort = normalizeClaudeCatalogEffort(
      catalog,
      resolvedEffort,
      resolvedModelSelection.model,
    );
    const ultracode = findDescriptor("ultracode")?.currentValue;
    const thinkingDescriptor = findDescriptor("thinking");
    const fastModeDescriptor = findDescriptor("fastMode");
    // Only a chosen value; otherwise Claude Code's own default applies, as in chat turns.
    const thinking =
      thinkingDescriptor?.type === "boolean"
        ? getModelSelectionBooleanOptionValue(resolvedModelSelection, "thinking")
        : undefined;
    const fastMode =
      fastModeDescriptor?.type === "boolean" ? fastModeDescriptor.currentValue : undefined;
    const launchArgSettings = yield* readClaudeLaunchArgSettings({
      settings: claudeSettings,
      // The investigated checkout holds the change under review, not the user's files.
      cwd: investigate?.projectCwd ?? cwd,
      fileSystem,
      path,
    }).pipe(
      Effect.mapError(
        (cause) => new TextGenerationError({ operation, detail: cause.message, cause }),
      ),
    );
    const invocationSettings = investigate
      ? investigationSettings(
          yield* readClaudeUserSettings(claudeSettings, workingDirectory, claudeEnvironment).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          ),
          launchArgSettings,
        )
      : launchArgSettings;
    const conflict = yield* claudeRouteConflict(
      claudeSettings,
      workingDirectory,
      claudeEnvironment,
      invocationSettings,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (conflict !== undefined)
      return yield* new TextGenerationError({ operation, detail: conflict });
    const aliasOverride = catalog.exactIds
      ? claudeAliasOverrideEnv(
          compileClaudeModelSelection(resolvedModelSelection, catalog).pinnedAlias,
        )
      : undefined;
    const settings = claudePrivateSettings({
      ...invocationSettings,
      disableAllHooks: true,
      ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
      ...(fastMode ? { fastMode: true } : {}),
      ...(typeof ultracode === "boolean" ? { ultracode } : {}),
      env: {
        ...(Predicate.isObject(invocationSettings?.env)
          ? Object.fromEntries(
              Object.entries(invocationSettings.env).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            )
          : {}),
        ...aliasOverride,
        ...(feature ? CLAUDE_FEATURE_ENV : {}),
      },
    });
    const commandEnvironment = feature
      ? { ...claudeEnvironment, ...CLAUDE_FEATURE_ENV }
      : claudeEnvironment;
    const settingsJson = yield* encodeJsonForOperation(
      operation,
      settings,
      "Failed to encode Claude CLI settings.",
    );
    // The user's settings can hold credentials; a file keeps them out of the process list.
    const settingsArgument = investigate
      ? yield* fileSystem
          .makeTempFileScoped({ prefix: "t3code-claude-settings-", suffix: ".json" })
          .pipe(
            Effect.tap((filePath) => fileSystem.writeFileString(filePath, settingsJson)),
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to write Claude CLI settings"),
            ),
          )
      : settingsJson;

    // `claude -p` accepts images only as content blocks of a stream-json user message.
    const apiModelId = resolveClaudeCatalogApiModelId(catalog, resolvedModelSelection);
    const imageBlocks = textOnlyModels.has(apiModelId) ? [] : yield* readImageBlocks(attachments);
    const imageStdin =
      imageBlocks.length > 0
        ? `${yield* encodeJsonForOperation(
            operation,
            {
              type: "user",
              message: { role: "user", content: [{ type: "text", text: prompt }, ...imageBlocks] },
            },
            "Failed to encode Claude CLI input.",
          )}\n`
        : undefined;

    const runClaudeCommand = Effect.fn("runClaudeJson.runClaudeCommand")(function* (
      noSessionPersistence: boolean,
      withImages: boolean,
    ) {
      const streamJson = withImages && imageStdin !== undefined;
      const streamOutput = streamJson || feature;
      const stdin = streamJson ? imageStdin : prompt;
      const managedMcpConfig = yield* hasClaudeManagedMcpConfig();
      if (feature && managedMcpConfig) {
        return yield* new TextGenerationError({
          operation,
          detail:
            "Claude Code cannot turn off the MCP servers in the managed MCP configuration, so it cannot run this feature.",
        });
      }
      const spawnCommand = yield* resolveSpawnCommand(
        claudeSettings.binaryPath || "claude",
        [
          "-p",
          ...(streamJson ? ["--input-format", "stream-json"] : []),
          ...(streamOutput
            ? ["--output-format", "stream-json", "--verbose"]
            : ["--output-format", "json"]),
          "--json-schema",
          jsonSchemaStr,
          "--model",
          apiModelId,
          ...(cliEffort ? ["--effort", cliEffort] : []),
          "--settings",
          settingsArgument,
          ...(investigate
            ? [
                "--tools",
                CLAUDE_INVESTIGATION_TOOLS,
                "--allowedTools",
                CLAUDE_INVESTIGATION_ALLOWED,
                "--disallowedTools",
                CLAUDE_INVESTIGATION_DENIED,
              ]
            : ["--tools", ""]),
          ...(investigate ? ["--setting-sources", ""] : []),
          "--disable-slash-commands",
          // Safe mode isolates customizations while retaining subscription authentication.
          // `--tools ""` already removes every tool; `--disallowedTools *` would also block the
          // internal tool that returns `structured_output`, so every isolated run would fail.
          ...(isolated ? ["--safe-mode", "--setting-sources", ""] : []),
          ...(noSessionPersistence ? [NO_SESSION_PERSISTENCE] : []),
          // managed-mcp.json already isolates servers and makes Claude reject this flag.
          ...(managedMcpConfig ? [] : ["--strict-mcp-config"]),
          "--permission-mode",
          "dontAsk",
        ],
        { env: commandEnvironment },
      );
      const input = Stream.encodeText(Stream.make(stdin));
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: commandEnvironment,
        cwd: workingDirectory,
        shell: spawnCommand.shell,
        stdin: isDispatchCurrent ? "pipe" : input,
        forceKillAfter: "1 second",
      });

      const checkDispatch = Effect.suspend(() =>
        isDispatchCurrent?.() === false
          ? Effect.fail(
              new TextGenerationError({
                operation,
                detail: "The provider or task admission changed before dispatch.",
              }),
            )
          : Effect.void,
      );
      if (beforeDispatch !== undefined) yield* beforeDispatch;
      if (isDispatchCurrent) yield* checkDispatch;
      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("claude", operation, cause, "Failed to spawn Claude CLI process"),
          ),
        );

      // The result can arrive before process exit. Report its usage before a later
      // cancellation or failure can discard the response.
      const featureStdout = child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.mapError((cause) =>
          normalizeCliError("claude", operation, cause, "Failed to collect process output"),
        ),
        Stream.runFoldEffect(
          () => "",
          (result, line) => {
            const event = Option.getOrUndefined(decodeJsonOption(line));
            if (!isClaudeResult(event)) return Effect.succeed(result);
            const success = event.subtype === "success" && event.is_error !== true;
            const usage = normalizeClaudeTurnTokenUsage(
              { subtype: success ? "success" : "error_during_execution", usage: event.usage },
              false,
              success ? "completed" : "failed",
            );
            return reportUsage(usage).pipe(Effect.as(line));
          },
        ),
      );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          feature ? featureStdout : readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to read Claude CLI exit code"),
            ),
          ),
          // Startup can yield after admission. Check again as stdin pulls the prompt.
          isDispatchCurrent
            ? input.pipe(
                Stream.tap(() => checkDispatch),
                Stream.run(child.stdin),
                Effect.mapError((cause) =>
                  normalizeCliError("claude", operation, cause, "Failed to write the prompt"),
                ),
              )
            : Effect.void,
        ],
        { concurrency: "unbounded" },
      );

      // stream-json prints one message per line and ends with the result message.
      return {
        stdout: streamJson && !feature ? (stdout.trim().split("\n").at(-1) ?? "") : stdout,
        stderr,
        exitCode,
      };
    });

    const runClaudeAttempt = (withImages: boolean) =>
      runClaudeCommand(true, withImages).pipe(
        Effect.filterOrElse(
          (result) =>
            result.exitCode === 0 || !result.stderr.includes(NO_SESSION_PERSISTENCE_REJECTED),
          () =>
            feature
              ? Effect.fail(
                  new TextGenerationError({
                    operation,
                    detail:
                      "This Claude Code version always saves a session. Update Claude Code to 2.0.63 or later to run this feature.",
                  }),
                )
              : runClaudeCommand(false, withImages),
        ),
      );

    const rawStdout = yield* runClaudeAttempt(true).pipe(
      // Text-only models (custom models behind Anthropic-compatible endpoints) reject image blocks.
      Effect.filterOrElse(
        (result) => result.exitCode === 0 || imageStdin === undefined,
        (imageResult) =>
          runClaudeAttempt(false).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                const imageFailure = `${imageResult.stdout}\n${imageResult.stderr}`;
                if (result.exitCode === 0 && IMAGES_UNSUPPORTED.test(imageFailure)) {
                  textOnlyModels.add(apiModelId);
                }
              }),
            ),
          ),
      ),
      Effect.flatMap(({ stdout, stderr, exitCode }) => {
        if (exitCode === 0) return Effect.succeed(stdout);
        const stderrDetail = stderr.trim();
        const stdoutDetail = stdout.trim();
        const results = claudeErrorResults(stdoutDetail);
        const detail =
          claudeErrorDetail(results) ?? (stderrDetail.length > 0 ? stderrDetail : stdoutDetail);
        // The model answered, but never in the requested shape.
        const modelAnswered = results.some(
          (result) => result.subtype === "error_max_structured_output_retries",
        );
        return Effect.fail(
          new TextGenerationError({
            operation,
            detail:
              detail.length > 0
                ? `Claude CLI command failed: ${detail}`
                : `Claude CLI command failed with code ${exitCode}.`,
            ...(modelAnswered ? { kind: "invalid-output" as const } : {}),
          }),
        );
      }),
      Effect.scoped,
      // A plugin's request is ended by the host's own deadline for its task, which may be longer
      // than this command otherwise gets; the command must not end it sooner.
      Effect.timeoutOption(
        investigate?.timeoutMs ??
          (feature ? FEATURE_GENERATION_TASK_MAX_TIMEOUT_MS : CLAUDE_TIMEOUT_MS),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({ operation, detail: "Claude CLI request timed out." }),
            ),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );

    const output = yield* decodeClaudeOutput(rawStdout).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude CLI returned unexpected output format.",
              cause,
            }),
          ),
      }),
    );
    const envelope = isClaudeOutputEnvelope(output)
      ? output
      : output.findLast((message) => message.type === "result");
    // Only a reply the model gave is unreadable. Other error results stopped the run before one.
    const modelAnswered =
      envelope !== undefined &&
      envelope.is_error !== true &&
      (envelope.subtype ?? "success") === "success";

    const decodeOutput = Schema.decodeEffect(
      outputSchemaJson,
      operation === "generateModelEvaluation" ? { onExcessProperty: "error" } : undefined,
    );
    return yield* decodeOutput(envelope?.structured_output).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude returned invalid structured output.",
              ...(modelAnswered ? { kind: "invalid-output" as const } : {}),
              cause,
            }),
          ),
      }),
    );
  });

  const generateFeature = (input: FeatureGenerationInput) =>
    Effect.scoped(runClaudeJson({ ...input, operation: "generateFeature" }));

  return {
    ...TextGenerationOperations.fromRunner(
      "ClaudeTextGeneration",
      <S extends Schema.Top>(request: TextGenerationOperations.Request<S>) =>
        Effect.scoped(runClaudeJson(request)),
      { enforcesOutputSchema: true, supportsInvestigation: true, supportsBlindEvaluation: true },
    ),
    ...(hasPinnedRoute && {
      featureGenerationRoute: Redacted.make(
        stableStringify(
          Object.fromEntries(
            CLAUDE_PINNED_ROUTE_ENV.map((name) => [name, claudeEnvironment[name]]),
          ),
        ),
      ),
    }),
    generateFeature,
  };
});
