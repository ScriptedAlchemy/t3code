import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { LastPassHostPolicy } from "../src/server/policy.ts";

const syntheticAccount = "fixture@example.test";
export const syntheticPassword = "  synthetic-lastpass-password\n";
export const syntheticUnusedValue = "synthetic-unused-item-field";
export const syntheticNativeAnswer = "synthetic-native-answer";
export const syntheticPromptReady = "SYNTHETIC_NATIVE_PROMPT_READY\n";

// macOS can add this variable when Node starts, even with an empty spawn environment.
export const syntheticRuntimeEnvironment = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const encoding = yield* spawner.string(
    ChildProcess.make(process.execPath, ["-p", "process.env.__CF_USER_TEXT_ENCODING ?? ''"], {
      extendEnv: false,
      env: {},
    }),
  );
  return encoding.trim() ? { __CF_USER_TEXT_ENCODING: encoding.trim() } : {};
});

export interface SyntheticLastPassScenario {
  readonly version?: string;
  readonly account?: string;
  readonly locked?: boolean;
  readonly items?: ReadonlyArray<unknown>;
  readonly stdout?: string;
  readonly stdoutBytes?: number;
  readonly rawBytes?: ReadonlyArray<number>;
  readonly stderr?: string;
  readonly showExit?: number;
  readonly hangOn?: "version" | "status" | "show" | "login";
  readonly afterRead?: { readonly account?: string; readonly locked?: boolean };
  readonly overrideAfterRead?: string;
  readonly nativePrompt?: "approve" | "cancel" | "fail" | "hang";
  readonly reprompt?: boolean;
  readonly loginMfa?: boolean;
  readonly loginExit?: number;
  readonly afterLogin?: { readonly account?: string; readonly locked?: boolean };
}

const Invocation = Schema.Struct({
  args: Schema.Array(Schema.String),
  env: Schema.Record(Schema.String, Schema.String),
  stdinBytes: Schema.Number,
});
const decodeInvocations = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Invocation)),
);
const encodeScenario = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const executableSource = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const directory = process.env.LPASS_HOME;
const scenarioPath = path.join(directory, "scenario.json");
const callsPath = path.join(directory, "invocations.json");
const scenario = JSON.parse(fs.readFileSync(scenarioPath, "utf8"));
const args = process.argv.slice(2);
const calls = JSON.parse(fs.readFileSync(callsPath, "utf8"));
calls.push({ args, env: { ...process.env }, stdinBytes: fs.readFileSync(0).length });
fs.writeFileSync(callsPath, JSON.stringify(calls));
const operation = args[0] === "--version" ? "version" : args[0];

const prompt = () => new Promise((resolve) => {
  if (process.env.LPASS_DISABLE_PINENTRY === "1" || !process.env.LPASS_PINENTRY) {
    resolve(false);
    return;
  }
  const child = childProcess.spawn(process.env.LPASS_PINENTRY, [], {
    env: process.env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let response = "";
  child.stdout.on("data", (chunk) => {
    if (scenario.nativePrompt === "hang") process.stdout.write(chunk);
    else response += chunk.toString("utf8");
  });
  child.once("error", () => resolve(false));
  child.once("close", (code) => resolve(code === 0 && response === "D synthetic-native-answer\nOK\n"));
  child.stdin.on("error", () => {});
  child.stdin.end("GETPIN\n");
});

const main = async () => {
  if (operation === scenario.hangOn) {
    setInterval(() => {}, 60000);
  } else if (operation === "version") {
    process.stdout.write("LastPass CLI v" + scenario.version + "\n");
  } else if (operation === "status") {
    if (scenario.locked) {
      process.stdout.write("Not logged in.\n");
      process.exitCode = 1;
    } else {
      process.stdout.write("Logged in as " + scenario.account + ".\n");
    }
  } else if (operation === "login") {
    const approved = await prompt();
    const mfaApproved = approved && (!scenario.loginMfa || await prompt());
    if (!mfaApproved || scenario.loginExit) {
      process.stderr.write("synthetic-native-answer");
      process.exitCode = scenario.loginExit || 1;
      return;
    }
    scenario.account = args[args.length - 1];
    scenario.locked = false;
    Object.assign(scenario, scenario.afterLogin);
    delete scenario.afterLogin;
    fs.writeFileSync(path.join(directory, "username"), scenario.account);
    fs.writeFileSync(scenarioPath, JSON.stringify(scenario));
    process.stdout.write("Success: Logged in as " + scenario.account + ".\n");
  } else if (operation === "show") {
    if (scenario.reprompt && !await prompt()) {
      process.stderr.write("synthetic-native-answer");
      process.exitCode = 1;
      return;
    }
    if (scenario.afterRead !== undefined) {
      Object.assign(scenario, scenario.afterRead);
      delete scenario.afterRead;
      fs.writeFileSync(scenarioPath, JSON.stringify(scenario));
    }
    if (scenario.overrideAfterRead !== undefined)
      fs.writeFileSync(path.join(directory, scenario.overrideAfterRead), "fixture override");
    if (scenario.stderr !== undefined) process.stderr.write(scenario.stderr);
    if (scenario.rawBytes !== undefined) process.stdout.write(Buffer.from(scenario.rawBytes));
    else if (scenario.stdoutBytes !== undefined) process.stdout.write("x".repeat(scenario.stdoutBytes));
    else process.stdout.write(scenario.stdout ?? JSON.stringify(scenario.items));
    process.exitCode = scenario.showExit ?? 0;
  } else {
    process.stderr.write("The synthetic executable refuses this command.");
    process.exitCode = 64;
  }
};
main().catch(() => { process.exitCode = 1; });
`;

const pinentrySource = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const directory = process.env.LPASS_HOME;
const scenario = JSON.parse(fs.readFileSync(path.join(directory, "scenario.json"), "utf8"));
const invocationsPath = path.join(directory, "prompts.json");
const activePath = path.join(directory, "native-prompt-active");
const invocations = JSON.parse(fs.readFileSync(invocationsPath, "utf8"));
invocations.push({ args: process.argv.slice(2), env: { ...process.env }, stdinBytes: fs.readFileSync(0).length });
fs.writeFileSync(invocationsPath, JSON.stringify(invocations));
fs.writeFileSync(activePath, "active");
const cleanup = () => { fs.rmSync(activePath, { force: true }); };
process.on("SIGTERM", () => { cleanup(); process.exit(0); });
if (scenario.nativePrompt === "hang") {
  process.stdout.write("SYNTHETIC_NATIVE_PROMPT_READY\n");
  setInterval(() => {}, 60000);
} else {
  cleanup();
  if (scenario.nativePrompt === "cancel" || scenario.nativePrompt === "fail") {
    process.exitCode = scenario.nativePrompt === "cancel" ? 1 : 2;
  } else {
    process.stdout.write("D synthetic-native-answer\nOK\n");
  }
}
`;

export const makeSyntheticLastPass = Effect.fn("LastPassTest.makeSyntheticExecutable")(function* (
  scenario: SyntheticLastPassScenario = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lastpass-test-" });
  const profilePath = path.join(root, "profile");
  yield* fs.makeDirectory(profilePath, { mode: 0o700 });
  const profile = yield* fs.realPath(profilePath);
  const executable = Effect.fn("LastPassTest.writeExecutable")(function* (
    name: string,
    source: string,
  ) {
    const filename = path.join(root, name);
    yield* fs.writeFileString(filename, "#!" + process.execPath + "\n" + source);
    yield* fs.chmod(filename, 0o700);
    return yield* fs.realPath(filename);
  });
  const binary = yield* executable("synthetic lpass", executableSource);
  const pinentry = yield* executable("synthetic pinentry", pinentrySource);
  const scenarioPath = path.join(profile, "scenario.json");
  const invocationsPath = path.join(profile, "invocations.json");
  const promptsPath = path.join(profile, "prompts.json");
  const writeScenario = (next: SyntheticLastPassScenario) =>
    encodeScenario({
      version: "1.6.2",
      account: syntheticAccount,
      items: [
        {
          id: "123456789",
          password: syntheticPassword,
          username: "synthetic-user",
          note: "synthetic-note\n\n",
          unused: syntheticUnusedValue,
        },
      ],
      ...next,
    }).pipe(Effect.flatMap((encoded) => fs.writeFileString(scenarioPath, encoded)));
  yield* writeScenario(scenario);
  yield* fs.writeFileString(path.join(profile, "username"), syntheticAccount);
  yield* fs.writeFileString(invocationsPath, "[]");
  yield* fs.writeFileString(promptsPath, "[]");
  const policy: LastPassHostPolicy = {
    binary,
    version: "1.6.2",
    profiles: { work: profile },
  };
  const interactivePolicy: LastPassHostPolicy = {
    ...policy,
    nativePrompt: {
      pinentry,
      environment: { DISPLAY: ":fixture" },
      agentTimeoutSeconds: 300,
    },
  };
  return {
    binary,
    profile,
    pinentry,
    policy,
    interactivePolicy,
    promptActivePath: path.join(profile, "native-prompt-active"),
    config: { account: syntheticAccount, profile: "work" },
    writeScenario,
    invocations: fs.readFileString(invocationsPath).pipe(Effect.flatMap(decodeInvocations)),
    prompts: fs.readFileString(promptsPath).pipe(Effect.flatMap(decodeInvocations)),
  };
});
