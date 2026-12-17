import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { parse as parseToml } from "smol-toml";

import {
  type CodexSettings,
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  type ServerProvider,
  TextGenerationError,
} from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  codexExecLaunchArgs,
  codexMcpListLaunchArgs,
  resolveCodexLaunchArgs,
} from "../provider/codexLaunchArgs.ts";
import { codexAppServerEnvironment, probeCodexCliVersion } from "../provider/CodexProvider.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import {
  normalizeCliError,
  toJsonSchemaObject,
} from "@t3tools/provider-core/server/textGenerationUtils";
import {
  codexModelFamily,
  getModelSelectionStringOptionValue,
  readCustomModelEntries,
} from "@t3tools/shared/model";
import { getCodexServiceTierOptionValue } from "../codexModelOptions.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const CODEX_TIMEOUT_MS = 180_000;
const CODEX_MCP_LIST_TIMEOUT_MS = 10_000;
// Plugins/apps add MCP servers; use trailing config overrides because --disable loses to user -c flags.
// Codex also reads the legacy connectors key for apps.
const CODEX_NO_PLUGIN_ARGS = [
  "--config",
  "features.connectors=false",
  "--config",
  "features.plugins=false",
  "--config",
  "features.apps=false",
] as const;
// Read-only still permits checkout inspection. Suppress Codex's discovery and tool features
// for host-supplied prompts. Codex exec has no blanket tool deny switch.
const CODEX_FEATURE_ARGS = [
  "project_doc_max_bytes=0",
  'developer_instructions=""',
  "notify=[]",
  "include_environment_context=false",
  'web_search="disabled"',
  "features.goals=false",
  "features.default_mode_request_user_input=false",
  "features.unbounded_connection_retries=false",
  "features.shell_tool=false",
  "features.shell_snapshot=false",
  "features.unified_exec=false",
  "features.code_mode=false",
  "features.view_image=false",
  "features.image_generation=false",
  "features.browser_use=false",
  "features.computer_use=false",
  "features.multi_agent=false",
  "features.multi_agent_v2=false",
  "agents.enabled=false",
  "features.memories=false",
  "features.workspace_dependencies=false",
  "features.skip_host_skill_discovery=true",
  "features.skill_mcp_dependency_install=false",
].flatMap((value) => ["--config", value]);
// Codex can apply --enable after all -c flags. A feature call never opts in to extra tools.
const withoutFeatureEnables = (args: ReadonlyArray<string>) =>
  args.filter(
    (arg, index) =>
      arg !== "--enable" && !arg.startsWith("--enable=") && args[index - 1] !== "--enable",
  );
// Only use provider table names. Never forward file contents or change the selected route.
// Codex rejects overrides for the reserved OpenAI provider.
const configuredProviders = (source: string): ReadonlyArray<string> => {
  const tables = parseToml(source).model_providers;
  return tables && typeof tables === "object" && !Array.isArray(tables)
    ? Object.keys(tables).filter((id) => /^[a-zA-Z0-9_-]+$/.test(id))
    : [];
};
const featureRetryArgs = (args: ReadonlyArray<string>, configured: ReadonlyArray<string>) => {
  const providers = new Set(configured);
  for (const arg of args) {
    const id = /^(?:(?:--config|-c)=)?model_providers\.([a-zA-Z0-9_-]+)(?:\.|\s*=)/.exec(arg)?.[1];
    if (id) providers.add(id);
  }
  providers.delete("openai");
  return [...providers].flatMap((id) => [
    "--config",
    `model_providers.${id}.request_max_retries=0`,
    "--config",
    `model_providers.${id}.stream_max_retries=0`,
  ]);
};
const decodeTurn = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literals(["turn.completed", "turn.failed", "error"]),
      message: Schema.optionalKey(Schema.String),
      usage: Schema.optionalKey(
        Schema.Struct({
          input_tokens: Schema.optionalKey(Schema.Unknown),
          cached_input_tokens: Schema.optionalKey(Schema.Unknown),
          output_tokens: Schema.optionalKey(Schema.Unknown),
          reasoning_output_tokens: Schema.optionalKey(Schema.Unknown),
        }),
      ),
    }),
  ),
);
const CodexMcpServers = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean })),
);
const decodeCodexMcpServers = Schema.decodeEffect(CodexMcpServers);

// mcp_servers={} merges instead of replacing; disable named entries and quote dotted names.
const codexMcpServersOff = (names: ReadonlyArray<string>): string | null =>
  names.length === 0
    ? null
    : `mcp_servers={${names.map((name) => `${JSON.stringify(name)}={enabled=false}`).join(",")}}`;
// Codex splits -c keys at the first "=" and on every dot, so only those names take a dotted flag.
const codexMcpServerOffFlags = (names: ReadonlyArray<string>) =>
  names.flatMap((name) =>
    name.includes(".") || name.includes("=")
      ? []
      : ["--config", `mcp_servers.${name}.enabled=false`],
  );
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
type CodexTextGenerationSnapshot = Pick<ServerProvider, "models" | "version" | "installedVersion">;
// Codex's own snake_case feature names; Codex special-cases an ephemeral "thread_title".
const CODEX_THREAD_SOURCE = {
  generateThreadTitle: "thread_title",
  generateFeature: "feature_generation",
  generateCommitMessage: "commit_message",
  generatePrContent: "pr_content",
  generateBranchName: "branch_name",
  generateReviewGuide: "review_guide",
  generateTranscriptionPostProcessing: "transcription_post_processing",
} as const satisfies Record<TextGenerationOperations.Operation, string>;
// Without it `codex exec` tags these threads "user", like a user's own chat. Codex 0.150 added it.
const codexThreadSourceArgs = (
  snapshot: CodexTextGenerationSnapshot,
  operation: TextGenerationOperations.Operation,
) => {
  const version =
    snapshot.installedVersion !== undefined ? snapshot.installedVersion : snapshot.version;
  return version != null &&
    parseSemver(version) !== null &&
    compareSemverVersions(version, "0.150.0") >= 0
    ? ["--thread-source", CODEX_THREAD_SOURCE[operation]]
    : [];
};
export const makeCodexTextGeneration = Effect.fn("makeCodexTextGeneration")(function* (
  codexConfig: CodexSettings,
  environment?: NodeJS.ProcessEnv,
  getSnapshot: Effect.Effect<CodexTextGenerationSnapshot> = Effect.succeed({
    models: [],
    version: null,
  }),
  resolveRuntime?: Effect.Effect<
    import("../provider/CodexManagedRuntime.ts").CodexEffectiveRuntime,
    import("@t3tools/contracts").ProviderSetupError,
    Scope.Scope
  >,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.service(ServerConfig.ServerConfig);
  const resolvedEnvironment = environment ?? process.env;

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
        normalizeCliError("codex", operation, cause, "Failed to collect process output"),
      ),
    );

  const removeTempFileDir = (filePath: string): Effect.Effect<void, never> =>
    fileSystem.remove(path.dirname(filePath), { recursive: true }).pipe(Effect.ignore);

  // Background fibers may inherit closed scopes that immediately reap temp files; write unscoped.
  const writeTempFile = (
    operation: string,
    prefix: string,
    content: string,
  ): Effect.Effect<string, TextGenerationError> =>
    fileSystem
      .makeTempFile({
        prefix: `t3code-${prefix}-${process.pid}-`,
      })
      .pipe(
        // Codex cannot open a path that runs through a symlinked temp directory (Arch's /tmp),
        // so hand it the resolved path.
        Effect.flatMap((filePath) =>
          fileSystem.realPath(filePath).pipe(Effect.orElseSucceed(() => filePath)),
        ),
        Effect.tap((filePath) =>
          fileSystem
            .writeFileString(filePath, content)
            .pipe(Effect.onError(() => removeTempFileDir(filePath))),
        ),
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: `Failed to write temp file`,
              cause,
            }),
        ),
      );

  const encodeJsonForOperation = (
    operation: TextGenerationOperations.Operation,
    value: unknown,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Failed to encode structured output schema.",
            cause,
          }),
      ),
    );

  const materializeImageAttachments = Effect.fn("materializeImageAttachments")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
  ) {
    if (!attachments || attachments.length === 0) {
      return [];
    }

    const imagePaths: string[] = [];
    for (const attachment of attachments) {
      if (attachment.type !== "image") {
        continue;
      }

      const resolvedPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      if (!resolvedPath || !path.isAbsolute(resolvedPath)) {
        continue;
      }
      const fileInfo = yield* fileSystem.stat(resolvedPath).pipe(Effect.orElseSucceed(() => null));
      if (!fileInfo || fileInfo.type !== "File") {
        continue;
      }
      imagePaths.push(resolvedPath);
    }
    return imagePaths;
  });

  // No override turns every MCP server off, so a run whose servers cannot be listed would leave
  // them able to act on the prompt; it fails instead.
  const listEnabledMcpServers = Effect.fn("listEnabledMcpServers")(function* (input: {
    readonly operation: TextGenerationOperations.Operation;
    readonly binary: string;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly launchArgs: ReadonlyArray<string>;
  }) {
    const failed = (reason: string, cause?: unknown) =>
      Effect.logWarning("codex mcp list failed; text generation stops", { reason }).pipe(
        Effect.andThen(
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: "Codex could not list its MCP servers to turn them off for this request.",
              ...(cause === undefined ? {} : { cause }),
            }),
          ),
        ),
      );
    const listed = yield* Effect.gen(function* () {
      const spawnCommand = yield* resolveSpawnCommand(
        input.binary,
        [...input.launchArgs, ...CODEX_NO_PLUGIN_ARGS, "mcp", "list", "--json"],
        { env: input.env },
      );
      const child = yield* commandSpawner.spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: input.env,
          cwd: input.cwd,
          shell: spawnCommand.shell,
          forceKillAfter: "1 second",
        }),
      );
      const [stdout, , exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.runDrain),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, exitCode };
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(CODEX_MCP_LIST_TIMEOUT_MS),
      Effect.catch((cause) => failed("spawn", cause)),
    );
    if (Option.isNone(listed)) return yield* failed("timeout");
    if (listed.value.exitCode !== 0) return yield* failed("exit");
    const servers = yield* decodeCodexMcpServers(listed.value.stdout).pipe(
      Effect.catch((cause) => failed("decode", cause)),
    );
    return servers.filter((server) => server.enabled).map((server) => server.name);
  });

  const runCodexJson = Effect.fn("runCodexJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchema: outputSchemaJson,
    modelSelection,
    attachments,
    investigate,
  }: TextGenerationOperations.Request<S>): Effect.fn.Return<
    S["Type"],
    TextGenerationError,
    S["DecodingServices"]
  > {
    const feature = operation === "generateFeature";
    const imagePaths = yield* materializeImageAttachments(attachments);
    const schemaJson = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
    );
    const schemaPath = yield* writeTempFile(operation, "codex-schema", schemaJson);
    const outputPath = yield* writeTempFile(operation, "codex-output", "").pipe(
      Effect.onError(() => removeTempFileDir(schemaPath)),
    );

    const runCodexCommand = Effect.fn("runCodexJson.runCodexCommand")(function* () {
      const resolved = resolveRuntime
        ? yield* resolveRuntime.pipe(
            Effect.mapError(
              (cause) => new TextGenerationError({ operation, detail: cause.detail }),
            ),
          )
        : undefined;
      const effectiveConfig = resolved?.config ?? codexConfig;
      const effectiveEnvironment = resolved?.environment ?? resolvedEnvironment;
      const snapshot = yield* getSnapshot;
      const models = snapshot.models;
      const requestedModel = modelSelection.model;
      const listed = models.filter((candidate) => !candidate.isCustom);
      // An unlisted slug is one this account can't run, e.g. gpt-6-luna on a ChatGPT login.
      const requestedFamily = codexModelFamily(requestedModel);
      const matchedModel = feature
        ? requestedModel
        : (models.find((candidate) => candidate.slug === requestedModel)?.slug ??
          // Managed snapshots omit configured custom models; send those as requested.
          readCustomModelEntries(codexConfig.customModels).find(
            (entry) => entry.slug === requestedModel,
          )?.slug ??
          listed.find((candidate) => codexModelFamily(candidate.slug) === requestedFamily)?.slug);
      const model =
        matchedModel ??
        listed.find((candidate) => candidate.isDefault)?.slug ??
        listed.find((candidate) => !candidate.isLegacy)?.slug ??
        listed[0]?.slug ??
        requestedModel;
      // The selection's options were chosen for the requested model and may not fit a fallback.
      const fellBack = matchedModel === undefined && model !== requestedModel;
      const launchArgs = resolveCodexLaunchArgs(effectiveConfig.launchArgs, effectiveEnvironment);
      const reasoningEffort =
        (fellBack
          ? undefined
          : getModelSelectionStringOptionValue(modelSelection, "reasoningEffort")) ??
        DEFAULT_TEXT_GENERATION_REASONING_EFFORT;
      const serviceTier =
        resolved || fellBack ? undefined : getCodexServiceTierOptionValue(modelSelection);
      const binary = effectiveConfig.binaryPath || "codex";
      const env: NodeJS.ProcessEnv = {
        ...codexAppServerEnvironment(effectiveEnvironment),
        ...(effectiveConfig.homePath
          ? {
              CODEX_HOME: expandHomePath(
                effectiveConfig.homePath,
                yield* HostProcess.HomeDirectory,
              ),
            }
          : {}),
      };
      // Managed auth is carried by the runtime's launch args. Give both commands the same
      // disposable home so neither inherits user instructions, skills, or MCP configuration.
      if (feature && resolved) env.CODEX_HOME = path.dirname(schemaPath);
      const mcpArgs = codexMcpListLaunchArgs(launchArgs);
      const enabledMcpServers = yield* listEnabledMcpServers({
        operation,
        binary,
        cwd,
        env,
        launchArgs: feature ? withoutFeatureEnables(mcpArgs) : mcpArgs,
      });
      const mcpServersOff = codexMcpServersOff(enabledMcpServers);
      const execLaunchArgs = codexExecLaunchArgs(launchArgs);
      // A user's daybreak=true fails models without Daybreak. Strict config rejects the key
      // before Codex 0.161. Probe the executable because discovery may predate a CLI replacement.
      // Unknown versions leave the key unset.
      const strictConfig = execLaunchArgs.includes("--strict-config");
      const strictConfigVersion = strictConfig
        ? yield* probeCodexCliVersion({ binaryPath: binary, cwd, environment: env })
        : null;
      const disableDaybreak =
        !strictConfig ||
        (strictConfigVersion != null &&
          parseSemver(strictConfigVersion) !== null &&
          compareSemverVersions(strictConfigVersion, "0.161.0") >= 0);
      // A launch-arg mcp_servers={...} table replaces ours and can re-enable dotted names.
      const launchArgsSetMcpTable = execLaunchArgs.some((arg) => /\bmcp_servers\s*=/.test(arg));
      const providers =
        feature && !resolved
          ? yield* fileSystem
              .readFileString(
                path.join(
                  env.CODEX_HOME ||
                    path.join(env.HOME || (yield* HostProcess.HomeDirectory), ".codex"),
                  "config.toml",
                ),
              )
              .pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "NotFound",
                  () => Effect.succeed(""),
                ),
                Effect.flatMap((source) =>
                  Effect.try({
                    try: () => configuredProviders(source),
                    catch: () => "invalid-provider-config" as const,
                  }),
                ),
                Effect.mapError(
                  (cause) =>
                    new TextGenerationError({
                      operation,
                      cause,
                      detail: "Could not read Codex provider settings to limit feature retries.",
                    }),
                ),
              )
          : [];
      const spawnCommand = yield* resolveSpawnCommand(
        binary,
        [
          "exec",
          // Before launch args: a later table would replace servers their -c flags define.
          ...(mcpServersOff ? ["--config", mcpServersOff] : []),
          ...(feature ? withoutFeatureEnables(execLaunchArgs) : execLaunchArgs),
          // A user's MCP server could act on the text-generation prompt.
          ...CODEX_NO_PLUGIN_ARGS,
          ...(mcpServersOff && launchArgsSetMcpTable ? ["--config", mcpServersOff] : []),
          // After launch args, so a launch arg's enabled=true cannot turn a server back on.
          ...codexMcpServerOffFlags(enabledMcpServers),
          ...(feature
            ? [...CODEX_FEATURE_ARGS, ...featureRetryArgs(execLaunchArgs, providers), "--json"]
            : []),
          "--ephemeral",
          ...codexThreadSourceArgs(snapshot, operation),
          "--skip-git-repo-check",
          "-s",
          "read-only",
          "--model",
          model,
          "--config",
          `model_reasoning_effort="${reasoningEffort}"`,
          // Current Codex gives hooks precedence over the historical codex_hooks alias.
          "--config",
          "features.codex_hooks=false",
          "--config",
          "features.hooks=false",
          ...(disableDaybreak ? ["--config", "daybreak=false"] : []),
          ...(serviceTier ? ["--config", `service_tier="${serviceTier}"`] : []),
          "--output-schema",
          schemaPath,
          "--output-last-message",
          outputPath,
          ...imagePaths.flatMap((imagePath) => ["--image", imagePath]),
          "-",
        ],
        { env: effectiveEnvironment },
      );
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env,
        cwd,
        shell: spawnCommand.shell,
        stdin: {
          stream: Stream.encodeText(Stream.make(prompt)),
        },
        forceKillAfter: "1 second",
      });

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("codex", operation, cause, "Failed to spawn Codex CLI process"),
          ),
        );

      // A single ephemeral exec produces one terminal snapshot. Persist it before
      // waiting for process exit or reading the separate last-message file.
      const reportUsage = yield* TextGenerationOperations.ReportUsage;
      const featureStdout = child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.mapError((cause) =>
          normalizeCliError("codex", operation, cause, "Failed to read Codex events"),
        ),
        Stream.runFoldEffect(
          () => false,
          (reported, line) => {
            const turn = Option.getOrUndefined(decodeTurn(line));
            if (reported || !turn) return Effect.succeed(reported);
            if (turn.type === "error") {
              // Some providers retry HTTP internally before the CLI emits its first reconnect event.
              if (!turn.message?.startsWith("Reconnecting")) return Effect.succeed(false);
              return Effect.fail(
                new TextGenerationError({
                  operation,
                  detail:
                    "Codex lost the response. Stopped before reconnecting. Usage is uncertain.",
                }),
              );
            }
            const usage = TextGenerationOperations.featureUsage(
              {
                inputTokens: turn.usage?.input_tokens,
                cachedInputTokens: turn.usage?.cached_input_tokens,
                outputTokens: turn.usage?.output_tokens,
                reasoningTokens: turn.usage?.reasoning_output_tokens,
              },
              turn.type === "turn.completed",
            );
            return reportUsage(usage).pipe(Effect.as(true));
          },
        ),
        Effect.flatMap((reported) =>
          reported ? Effect.void : reportUsage(TextGenerationOperations.featureUsage({}, false)),
        ),
        Effect.as(""),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          feature ? featureStdout : readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("codex", operation, cause, "Failed to read Codex CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      if (exitCode !== 0) {
        const stderrDetail = stderr.trim();
        const stdoutDetail = stdout.trim();
        const detail = stderrDetail.length > 0 ? stderrDetail : stdoutDetail;
        return yield* new TextGenerationError({
          operation,
          detail:
            detail.length > 0
              ? `Codex CLI command failed: ${detail}`
              : `Codex CLI command failed with code ${exitCode}.`,
        });
      }
    });

    const cleanup = Effect.all([removeTempFileDir(schemaPath), removeTempFileDir(outputPath)], {
      concurrency: "unbounded",
    }).pipe(Effect.asVoid);

    return yield* Effect.gen(function* () {
      yield* runCodexCommand().pipe(
        Effect.scoped,
        Effect.timeoutOption(investigate?.timeoutMs ?? CODEX_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({ operation, detail: "Codex CLI request timed out." }),
              ),
            onSome: () => Effect.void,
          }),
        ),
      );

      const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(outputSchemaJson));

      return yield* fileSystem.readFileString(outputPath).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Failed to read Codex output file.",
              cause,
            }),
        ),
        Effect.flatMap(decodeOutput),
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new TextGenerationError({
                operation,
                detail: "Codex returned invalid structured output.",
                cause,
              }),
            ),
        }),
      );
    }).pipe(Effect.ensuring(cleanup));
  });

  const generateFeature: NonNullable<ProviderInstance["textGeneration"]["generateFeature"]> = ({
    cwd,
    modelSelection,
    prompt,
    outputSchema,
  }) => runCodexJson({ operation: "generateFeature", cwd, modelSelection, prompt, outputSchema });

  return {
    ...TextGenerationOperations.fromRunner("CodexTextGeneration", runCodexJson, {
      enforcesOutputSchema: true,
    }),
    generateFeature,
  };
});
