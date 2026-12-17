import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  ClaudeSettings,
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import type { TurnTokenUsage } from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { sanitizeThreadTitle } from "@t3tools/provider-core/server/textGenerationUtils";
import { makeClaudeTextGeneration } from "./ClaudeTextGeneration.ts";
import { ReportUsage } from "@t3tools/provider-core/server/textGenerationOperations";
import { buildTranscriptionPostProcessingPrompt } from "./TranscriptionPostProcessing.ts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

interface SpawnedClaude {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: ChildProcess.CommandOptions["env"];
  readonly stdin: string;
}

// Records each Claude command and answers like a CLI that rejects the flags `rejectArg` names.
function makeRecordingSpawner(input: {
  readonly stdout: string;
  readonly rejectArg?: string;
  readonly exitCode?: number;
}) {
  const spawned: Array<SpawnedClaude> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const standard = command as ChildProcess.StandardCommand;
      const stdinOption = standard.options.stdin;
      const stdinStream =
        typeof stdinOption === "object" && "stream" in stdinOption ? stdinOption.stream : undefined;
      // Every other stdin option is a string or a file descriptor.
      const stdin =
        typeof stdinStream === "object"
          ? yield* stdinStream.pipe(Stream.decodeText(), Stream.mkString)
          : "";
      const args = standard.args.map(String);
      spawned.push({
        command: standard.command,
        args,
        cwd: standard.options.cwd,
        env: standard.options.env,
        stdin,
      });
      const rejected = input.rejectArg !== undefined && args.includes(input.rejectArg);
      const exitCode = Effect.succeed(
        ChildProcessSpawner.ExitCode(rejected ? 1 : (input.exitCode ?? 0)),
      );
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code }) as const),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(rejected ? "" : input.stdout)),
        stderr: Stream.encodeText(
          Stream.make(rejected ? `error: unknown option '${input.rejectArg}'\n` : ""),
        ),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }).pipe(Effect.orDie),
  );
  return { spawned, spawner };
}

const argAfter = (args: ReadonlyArray<string>, flag: string) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};

const layerClaudeTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

// The stub behaviour lives in Node so the same implementation runs on Windows,
// where a shebang file is not executable and would fall through to the real
// Claude CLI on PATH; `writeFakeCli` picks the launcher shape per host.
function makeFakeClaudeBinary(dir: string) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const binDir = path.join(dir, "bin");
    const fixturePath = yield* path.fromFileUrl(
      new URL("./testing/ClaudeTextGeneration.fixture.mjs", import.meta.url),
    );
    const source = yield* fs.readFileString(fixturePath);
    writeFakeCli({
      directory: binDir,
      name: "claude",
      platform,
      source,
    });
    return binDir;
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    expectedTools?: string;
    argsMustNotContain?: string;
    stdinMustContain?: string;
    stdinMustNotContain?: string;
    imageRejection?: string;
    imageAttemptLog?: string;
    configDirMustBe?: string;
    cwdMustNotBe?: string;
    settingsLog?: string;
    claudeConfig?: Partial<ClaudeSettings>;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-text-" });
    const binDir = yield* makeFakeClaudeBinary(tempDir);
    const pathDelimiter = (yield* HostProcess.isWindows) ? ";" : ":";
    const hostEnv = yield* HostProcess.Environment;
    const fakeClaudeEnv: Record<string, string | undefined> = {
      T3_FAKE_CLAUDE_OUTPUT: input.output,
      T3_FAKE_CLAUDE_EXIT_CODE: input.exitCode === undefined ? undefined : String(input.exitCode),
      T3_FAKE_CLAUDE_STDERR: input.stderr,
      T3_FAKE_CLAUDE_EXPECTED_TOOLS: input.expectedTools,
      T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN: input.argsMustContain,
      T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN: input.argsMustNotContain,
      T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN: input.stdinMustContain,
      T3_FAKE_CLAUDE_STDIN_MUST_NOT_CONTAIN: input.stdinMustNotContain,
      T3_FAKE_CLAUDE_IMAGE_REJECTION: input.imageRejection,
      T3_FAKE_CLAUDE_IMAGE_ATTEMPT_LOG: input.imageAttemptLog,
      T3_FAKE_CLAUDE_CWD_MUST_NOT_BE: input.cwdMustNotBe,
      T3_FAKE_CLAUDE_SETTINGS_LOG: input.settingsLog,
      T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE: input.configDirMustBe,
    };
    const environment: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(hostEnv).filter(([name]) => !name.startsWith("T3_FAKE_CLAUDE_")),
      ),
      ...Object.fromEntries(
        Object.entries(fakeClaudeEnv).filter(([, value]) => value !== undefined),
      ),
      PATH: `${binDir}${pathDelimiter}${hostEnv.PATH ?? ""}`,
    };

    const config = decodeClaudeSettings(input.claudeConfig ?? {});
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      environment,
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

const reviewGuideInput = {
  number: 12,
  title: "Review a change",
  description: "",
  baseBranch: "main",
  baseCommit: "base",
  settledReview: "",
  modelSelection: createModelSelection(
    ProviderInstanceId.make("claudeAgent"),
    SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  ),
};

const FeatureOutput = Schema.Struct({ summary: Schema.String });

function generateFeatureWith(
  recorder: ReturnType<typeof makeRecordingSpawner>,
  input: {
    readonly cwd: string;
    readonly model: string;
    readonly options?: Parameters<typeof createModelSelection>[2];
    readonly claudeConfig?: Partial<ClaudeSettings>;
  },
) {
  return Effect.gen(function* () {
    const textGeneration = yield* makeClaudeTextGeneration(
      decodeClaudeSettings(input.claudeConfig ?? {}),
      {},
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recorder.spawner));
    expect(textGeneration.generateFeature).toBeDefined();
    return yield* textGeneration.generateFeature!({
      cwd: input.cwd,
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        input.model,
        input.options,
      ),
      prompt: "Summarize the supplied context.",
      outputSchema: FeatureOutput,
    });
  });
}

it.layer(layerClaudeTextGenerationTest)("ClaudeTextGeneration", (it) => {
  it.effect(
    "runs a feature once in the host's directory with the mapped model and no tools, session, MCP or hooks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-feature-" });
        const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-home-" });
        const recorder = makeRecordingSpawner({
          stdout:
            JSON.stringify({
              type: "result",
              subtype: "success",
              structured_output: { summary: "done" },
              usage: { input_tokens: 42, cache_read_input_tokens: 7, output_tokens: 3 },
            }) + "\n",
        });
        const usage: TurnTokenUsage[] = [];

        const result = yield* generateFeatureWith(recorder, {
          cwd,
          // An alias of the capable model; its default context window adds a suffix.
          model: "synthetic-collision",
          options: [{ id: "effort", value: "max" }],
          claudeConfig: {
            homePath,
            launchArgs: `--settings '{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example"}}'`,
          },
        }).pipe(
          Effect.provideService(ReportUsage, (value) =>
            Effect.sync(() => {
              usage.push(value);
            }),
          ),
        );

        expect(result).toEqual({ summary: "done" });
        expect(usage).toEqual([
          {
            usageStatus: "complete",
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 49,
            cachedInputTokens: 7,
            outputTokens: 3,
          },
        ]);
        expect(recorder.spawned).toHaveLength(1);
        const [spawned] = recorder.spawned;
        expect(spawned!.command).toBe("claude");
        expect(spawned!.cwd).toBe(cwd);
        expect(spawned!.stdin).toBe("Summarize the supplied context.");
        // The instance's own Claude home, and so its sign-in.
        expect(spawned!.env?.CLAUDE_CONFIG_DIR).toBe(homePath);
        expect(spawned!.env?.CLAUDE_CODE_MAX_RETRIES).toBe("0");
        const args = spawned!.args;
        expect(args[0]).toBe("-p");
        expect(argAfter(args, "--output-format")).toBe("stream-json");
        expect(argAfter(args, "--model")).toBe(`${SYNTHETIC_CLAUDE_CAPABLE_MODEL}[expanded]`);
        expect(argAfter(args, "--effort")).toBe("max");
        expect(argAfter(args, "--tools")).toBe("");
        expect(argAfter(args, "--permission-mode")).toBe("dontAsk");
        expect(args).toEqual(
          expect.arrayContaining([
            "--no-session-persistence",
            "--strict-mcp-config",
            "--disable-slash-commands",
          ]),
        );
        expect(args).not.toContain("--fallback-model");
        expect(args).not.toContain("--allowedTools");
        expect(args).not.toContain("--dangerously-skip-permissions");
        expect(JSON.parse(argAfter(args, "--json-schema")!)).toMatchObject({
          type: "object",
          properties: { summary: { type: "string" } },
          required: ["summary"],
        });
        expect(JSON.parse(argAfter(args, "--settings")!)).toEqual({
          env: {
            ANTHROPIC_BASE_URL: "https://gateway.example",
            CLAUDE_CODE_MAX_RETRIES: "0",
            CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
            CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES: "0",
            CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
          },
          disableAllHooks: true,
        });
      }),
  );

  it.effect("fails a feature on a Claude Code that cannot skip saving the session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-feature-" });
      const recorder = makeRecordingSpawner({
        stdout: JSON.stringify({ structured_output: { summary: "done" } }),
        rejectArg: "--no-session-persistence",
      });

      const error = yield* Effect.flip(
        generateFeatureWith(recorder, { cwd, model: SYNTHETIC_CLAUDE_STANDARD_MODEL }).pipe(
          Effect.asVoid,
        ),
      );

      expect(error.operation).toBe("generateFeature");
      expect(error.detail).toContain("2.0.63");
      expect(recorder.spawned).toHaveLength(1);
      expect(recorder.spawned[0]!.args).toContain("--no-session-persistence");
    }),
  );

  it.effect("leaves usage unavailable when Claude labels a failed request as success", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-feature-" });
      const recorder = makeRecordingSpawner({
        exitCode: 1,
        stdout:
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: true,
            result: "Response lost",
            usage: { input_tokens: 0, output_tokens: 0 },
          }) + "\n",
      });
      const usage: TurnTokenUsage[] = [];
      const failure = yield* generateFeatureWith(recorder, {
        cwd,
        model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
      }).pipe(
        Effect.provideService(ReportUsage, (value) =>
          Effect.sync(() => {
            usage.push(value);
          }),
        ),
        Effect.asVoid,
        Effect.flip,
      );
      expect(failure.detail).toContain("Response lost");
      expect(usage).toEqual([
        { usageStatus: "unavailable", usageScope: "main_agent", hasSubagents: false },
      ]);
    }),
  );

  it.effect("still retries a thread title without --no-session-persistence on an older CLI", () =>
    Effect.gen(function* () {
      const recorder = makeRecordingSpawner({
        stdout: JSON.stringify({ structured_output: { title: "Older CLI" } }),
        rejectArg: "--no-session-persistence",
      });
      const textGeneration = yield* makeClaudeTextGeneration(
        decodeClaudeSettings({}),
        {},
        Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recorder.spawner));

      const generated = yield* textGeneration.generateThreadTitle({
        cwd: process.cwd(),
        message: "Name this thread",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          SYNTHETIC_CLAUDE_STANDARD_MODEL,
        ),
      });

      expect(generated.title).toBe("Older CLI");
      expect(recorder.spawned.map(({ args }) => args.includes("--no-session-persistence"))).toEqual(
        [true, false],
      );
    }),
  );

  it.effect("refuses a feature when a managed MCP configuration keeps servers on", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-feature-" });
      const managedMcpPath = "/etc/claude-code/managed-mcp.json";
      const recorder = makeRecordingSpawner({
        stdout: JSON.stringify({ structured_output: { summary: "done" } }),
      });

      const error = yield* Effect.flip(
        generateFeatureWith(recorder, { cwd, model: SYNTHETIC_CLAUDE_STANDARD_MODEL }).pipe(
          Effect.asVoid,
        ),
      ).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: (filePath) =>
            filePath === managedMcpPath ? Effect.succeed(true) : fs.exists(filePath),
        }),
      );

      expect(error.operation).toBe("generateFeature");
      expect(error.detail).toContain("managed MCP configuration");
      expect(recorder.spawned).toHaveLength(0);
    }),
  );

  it.effect("gives a review guide the user's settings without their pre-approved tools", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-guide-" });
      const home = path.join(root, "home");
      yield* fs.makeDirectory(home);
      yield* fs.writeFileString(
        path.join(home, "settings.json"),
        JSON.stringify({
          env: { ENDPOINT: "user", SHARED: "user" },
          permissions: { allow: ["Bash(touch:*)"], deny: ["Read(./private/**)"] },
        }),
      );
      const settingsLog = path.join(root, "settings.json");
      const launchSettings = JSON.stringify({
        env: { SHARED: "launch" },
        permissions: { allow: ["Bash(npm test:*)"], deny: ["Read(./keys/**)"] },
      });
      yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { stops: [] } }),
          // The CLI loads no settings file of its own.
          argsMustContain: "--setting-sources  --disable-slash-commands",
          argsMustNotContain: "ENDPOINT",
          expectedTools: "Read,Grep,Glob,Bash",
          settingsLog,
          claudeConfig: { homePath: home, launchArgs: `--settings '${launchSettings}'` },
        },
        (textGeneration) =>
          textGeneration.generateReviewGuide({
            ...reviewGuideInput,
            cwd: process.cwd(),
            projectCwd: process.cwd(),
          }),
      );
      expect(JSON.parse(yield* fs.readFileString(settingsLog))).toEqual({
        env: { ENDPOINT: "user", SHARED: "launch" },
        permissions: { deny: ["Read(./private/**)", "Read(./keys/**)"] },
        disableAllHooks: true,
      });
    }),
  );

  it.effect(
    "generates thread titles outside the project with tools, skills, and hooks disabled",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title:
                '  "Reconnect failures after restart because the session state does not recover"  ',
            },
          }),
          cwdMustNotBe: process.cwd(),
          stdinMustContain: "/call-script",
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "/call-script",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(
              sanitizeThreadTitle(
                '"Reconnect failures after restart because the session state does not recover"',
              ),
            );
          }),
      ),
  );

  // With --json-schema enforcing the shape, also asking for a JSON object makes Haiku put
  // a JSON string inside the "transcription" field.
  it.effect("does not ask for a JSON object in voice cleanup when the schema enforces it", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: { transcription: "Did anything cause this reboot?" },
        }),
        argsMustContain: "--json-schema",
        stdinMustContain: "did anything cause this reboot",
        stdinMustNotContain: "Return only a JSON object",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateTranscriptionPostProcessing({
            cwd: process.cwd(),
            prompt: buildTranscriptionPostProcessingPrompt(
              DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
              "did anything cause this reboot",
              { text: "", selection: { start: 0, end: 0 } },
            ),
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });
          expect(generated.transcription).toBe("Did anything cause this reboot?");
        }),
    ),
  );

  // A rejection of this request's images says nothing about the model.
  it.effect("still generates text when images are rejected", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const logDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-image-log-" });
      const imageAttemptLog = path.join(logDir, "image-attempts.log");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { branch: "fix/login-button" } }),
          imageRejection:
            "At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels",
          imageAttemptLog,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const attachmentId = "thread-1-claude-text-only-attachment";
            const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
            yield* fs.makeDirectory(attachmentsDir, { recursive: true });
            yield* fs.writeFile(imagePath, Buffer.from("hello"));
            const generate = textGeneration.generateBranchName({
              cwd: process.cwd(),
              message: "fix this",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            const [first, second] = yield* Effect.all([generate, generate]).pipe(
              Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)),
            );

            expect(first.branch).toBe("fix/login-button");
            expect(second.branch).toBe("fix/login-button");
            const attempts = yield* fs.readFileString(imageAttemptLog);
            expect(attempts.trim().split("\n")).toHaveLength(2);
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("runs Claude text generation with the configured CLAUDE_CONFIG_DIR", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeConfigDir = path.join(process.cwd(), ".claude-work-test");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Use Claude home",
            },
          }),
          configDirMustBe: claudeConfigDir,
          claudeConfig: { homePath: claudeConfigDir },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use Claude home"));
          }),
      );
    }),
  );

  it.effect("passes --settings from the instance launch args to Claude text generation", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Use instance settings",
          },
        }),
        argsMustContain: `"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}`,
        claudeConfig: {
          launchArgs: `--settings '{"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}}'`,
        },
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "thread title",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe(sanitizeThreadTitle("Use instance settings"));
        }),
    ),
  );

  it.effect("reads the result from verbose Claude output when generating a title", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify([
          { type: "system", subtype: "init" },
          { type: "assistant", message: { content: [] } },
          { type: "user", message: { content: [] } },
          { type: "rate_limit_event" },
          {
            type: "result",
            subtype: "success",
            result: '{"title":"Refresh ev-stg APP ASG Instances"}',
            structured_output: { title: "Refresh ev-stg APP ASG Instances" },
          },
        ]),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Refresh ev-stg APP ASG instances",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Refresh ev-stg APP ASG Instances");
        }),
    ),
  );

  it.effect("reports the stdout error over a stderr notice when the Claude CLI fails", () => {
    const apiError = "API Error: 400 Model blocked by guardrail: 4 endpoints excluded";
    const wrapperNotice = "Using the OpenRouter credential from the global credential file.";
    return withFakeClaudeEnv(
      {
        output: JSON.stringify({ is_error: true, api_error_status: 400, result: apiError }),
        stderr: wrapperNotice,
        exitCode: 1,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Name this thread",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            }),
          );

          expect(error.detail).toBe(`Claude CLI command failed: ${apiError}`);
        }),
    );
  });
});
