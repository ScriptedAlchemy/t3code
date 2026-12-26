import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class LocalMacSigningInputError extends Schema.TaggedError<LocalMacSigningInputError>()(
  "LocalMacSigningInputError",
  { reason: Schema.Literals(["missing-app-id", "invalid-app-id", "invalid-fingerprint"]) },
) {
  override get message() {
    switch (this.reason) {
      case "missing-app-id":
        return "Missing macOS app ID.";
      case "invalid-app-id":
        return "Expected a valid macOS bundle identifier.";
      case "invalid-fingerprint":
        return "T3CODE_LOCAL_MAC_SIGNING_IDENTITY must be a SHA-1 signing identity fingerprint.";
    }
  }
}

class LocalMacBundleIdentifierMismatchError extends Schema.TaggedError<LocalMacBundleIdentifierMismatchError>()(
  "LocalMacBundleIdentifierMismatchError",
  { app: Schema.String, expected: Schema.String, actual: Schema.String },
) {
  override get message() {
    return `Expected bundle identifier ${this.expected}, got ${this.actual} in ${this.app}.`;
  }
}

const SigningStep = Schema.Literals(["read bundle identifier", "sign", "verify signature"]);

class LocalMacSigningCommandError extends Schema.TaggedError<LocalMacSigningCommandError>()(
  "LocalMacSigningCommandError",
  {
    app: Schema.String,
    step: SigningStep,
    exitCode: Schema.optionalKey(Schema.Int),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message() {
    const status = this.exitCode === undefined ? "" : ` (exit ${this.exitCode})`;
    return `Could not ${this.step} for ${this.app}${status}.`;
  }
}

const runSigningCommand = Effect.fn("localMacSigning.runCommand")(function* (
  app: string,
  step: typeof SigningStep.Type,
  command: ChildProcess.Command,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [stdout, exitCode] = yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(command);
    return yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], {
      concurrency: 2,
    });
  }).pipe(Effect.mapError((cause) => new LocalMacSigningCommandError({ app, step, cause })));

  if (exitCode !== 0) {
    return yield* new LocalMacSigningCommandError({ app, step, exitCode });
  }
  return stdout;
}, Effect.scoped);

export const signLocalMacApp = Effect.fn("localMacSigning.signApp")(function* (
  app: string,
  appId: string,
  fingerprint: string,
) {
  if (!/^[a-fA-F0-9]{40}$/.test(fingerprint)) {
    return yield* new LocalMacSigningInputError({ reason: "invalid-fingerprint" });
  }
  if (!/^[a-zA-Z0-9.-]+$/.test(appId)) {
    return yield* new LocalMacSigningInputError({ reason: "invalid-app-id" });
  }

  const path = yield* Path.Path;
  const plist = path.join(app, "Contents", "Info.plist");
  const bundleIdentifier = yield* runSigningCommand(
    app,
    "read bundle identifier",
    ChildProcess.make("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", plist], {
      stderr: "inherit",
    }),
  );
  const actual = bundleIdentifier.trim();
  if (actual !== appId) {
    return yield* new LocalMacBundleIdentifierMismatchError({ app, expected: appId, actual });
  }

  const requirement = `identifier "${appId}" and certificate leaf = H"${fingerprint}"`;
  const stdio = { stdin: "inherit", stdout: "inherit", stderr: "inherit" } as const;
  yield* runSigningCommand(
    app,
    "sign",
    ChildProcess.make(
      "/usr/bin/codesign",
      [
        "--force",
        "--sign",
        fingerprint,
        "--preserve-metadata=identifier,entitlements,flags,runtime",
        `-r=designated => ${requirement}`,
        app,
      ],
      stdio,
    ),
  );
  yield* runSigningCommand(
    app,
    "verify signature",
    ChildProcess.make(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", `-R=${requirement}`, app],
      stdio,
    ),
  );
});
