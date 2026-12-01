import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { LastPassHostPolicy } from "../src/server/policy.ts";

export const syntheticAccount = "fixture@example.test";
export const syntheticPassword = "  synthetic-lastpass-password\n";
export const syntheticUnusedValue = "synthetic-unused-item-field";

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
  readonly hangOn?: "version" | "status" | "show";
  readonly afterRead?: { readonly account?: string; readonly locked?: boolean };
  readonly overrideAfterRead?: string;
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
const directory = process.env.LPASS_HOME;
const scenarioPath = path.join(directory, "scenario.json");
const callsPath = path.join(directory, "invocations.json");
const scenario = JSON.parse(fs.readFileSync(scenarioPath, "utf8"));
const args = process.argv.slice(2);
const calls = JSON.parse(fs.readFileSync(callsPath, "utf8"));
calls.push({ args, env: { ...process.env }, stdinBytes: fs.readFileSync(0).length });
fs.writeFileSync(callsPath, JSON.stringify(calls));
const operation = args[0] === "--version" ? "version" : args[0];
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
} else if (operation === "show") {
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
  const binaryPath = path.join(root, "synthetic lpass");
  yield* fs.writeFileString(binaryPath, `#!${process.execPath}\n${executableSource}`);
  yield* fs.chmod(binaryPath, 0o700);
  const binary = yield* fs.realPath(binaryPath);
  const scenarioPath = path.join(profile, "scenario.json");
  const invocationsPath = path.join(profile, "invocations.json");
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
  yield* fs.writeFileString(invocationsPath, "[]");
  const policy: LastPassHostPolicy = {
    binary,
    version: "1.6.2",
    profiles: { work: profile },
  };
  return {
    binary,
    profile,
    policy,
    config: { account: syntheticAccount, profile: "work" },
    writeScenario,
    invocations: fs.readFileString(invocationsPath).pipe(Effect.flatMap(decodeInvocations)),
  };
});
