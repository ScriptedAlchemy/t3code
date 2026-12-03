import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { definition, parseLastPassReference, type LastPassConfig } from "../shared/definition.ts";
import { LastPassHostPolicy } from "./policy.ts";

class LastPassError extends Schema.TaggedError<LastPassError>()("LastPassError", {
  reason: Schema.Literals([
    "configuration",
    "executable",
    "version",
    "account",
    "interaction",
    "failed",
  ]),
}) {}

const Item = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,31}$(?![\s\S])/)),
  password: Schema.optionalKey(Schema.String),
  username: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
});
const decodeItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Item).check(Schema.isMinLength(1), Schema.isMaxLength(1))),
);
const isHostPolicy = Schema.is(LastPassHostPolicy);
const isLastPassError = Schema.is(LastPassError);

interface PinnedProfile {
  readonly binary: string;
  readonly directory: string;
  readonly configuredDirectory: string;
  readonly account: string;
}

interface PinnedPrompt {
  readonly binary: string;
  readonly configuredBinary: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly agentTimeoutSeconds: number;
}

const unavailable = (error: LastPassError) =>
  ({ status: "unavailable", reason: error.reason }) as const;

const pinExecutable = Effect.fn("LastPass.pinExecutable")(function* (
  configured: string,
  reason: "executable" | "interaction",
) {
  const fs = yield* FileSystem.FileSystem;
  const binary = yield* fs
    .realPath(configured)
    .pipe(Effect.mapError(() => new LastPassError({ reason })));
  const info = yield* fs.stat(binary).pipe(Effect.mapError(() => new LastPassError({ reason })));
  if (info.type !== "File") return yield* new LastPassError({ reason });
  return binary;
});

const checkProfile = Effect.fn("LastPass.checkProfile")(function* (profile: PinnedProfile) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs
    .realPath(profile.configuredDirectory)
    .pipe(Effect.mapError(() => new LastPassError({ reason: "configuration" })));
  if (directory !== profile.directory) return yield* new LastPassError({ reason: "configuration" });
  const names = yield* fs
    .readDirectory(directory)
    .pipe(Effect.mapError(() => new LastPassError({ reason: "configuration" })));
  if (
    names.some((name) => name === "env" || name === "plaintext_key" || name.startsWith("alias."))
  ) {
    return yield* new LastPassError({ reason: "configuration" });
  }
  if (names.includes("username")) {
    const accountPath = directory + "/username";
    const info = yield* fs
      .stat(accountPath)
      .pipe(Effect.mapError(() => new LastPassError({ reason: "account" })));
    if (info.type !== "File" || info.size > 1024)
      return yield* new LastPassError({ reason: "account" });
    const account = yield* fs
      .readFileString(accountPath)
      .pipe(Effect.mapError(() => new LastPassError({ reason: "account" })));
    if (account !== profile.account) return yield* new LastPassError({ reason: "account" });
  }
});

const pinProfile = Effect.fn("LastPass.pinProfile")(function* (
  policy: LastPassHostPolicy,
  config: LastPassConfig,
) {
  const configuredDirectory = Object.hasOwn(policy.profiles, config.profile)
    ? policy.profiles[config.profile]
    : undefined;
  if (configuredDirectory === undefined)
    return yield* new LastPassError({ reason: "configuration" });
  const fs = yield* FileSystem.FileSystem;
  const binary = yield* pinExecutable(policy.binary, "executable");
  const directory = yield* fs
    .realPath(configuredDirectory)
    .pipe(Effect.mapError(() => new LastPassError({ reason: "configuration" })));
  const directoryInfo = yield* fs
    .stat(directory)
    .pipe(Effect.mapError(() => new LastPassError({ reason: "configuration" })));
  if (directoryInfo.type !== "Directory")
    return yield* new LastPassError({ reason: "configuration" });
  const profile = { binary, directory, configuredDirectory, account: config.account };
  yield* checkProfile(profile);
  return profile;
});

const pinPrompt = Effect.fn("LastPass.pinPrompt")(function* (
  policy: LastPassHostPolicy["nativePrompt"],
) {
  if (policy === undefined) return yield* new LastPassError({ reason: "interaction" });
  const binary = yield* pinExecutable(policy.pinentry, "interaction");
  return {
    binary,
    configuredBinary: policy.pinentry,
    environment: policy.environment ?? {},
    agentTimeoutSeconds: policy.agentTimeoutSeconds ?? 300,
  } satisfies PinnedPrompt;
});

const checkPrompt = Effect.fn("LastPass.checkPrompt")(function* (prompt: PinnedPrompt) {
  const binary = yield* pinExecutable(prompt.configuredBinary, "interaction");
  if (binary !== prompt.binary) return yield* new LastPassError({ reason: "interaction" });
});

const collectOutput = <E>(stream: Stream.Stream<Uint8Array, E>, maxBytes: number) =>
  stream.pipe(
    Stream.runFoldEffect(
      () => ({ size: 0, chunks: [] as Uint8Array[] }),
      (state, chunk) => {
        const size = state.size + chunk.byteLength;
        if (size > maxBytes) return Effect.fail(new LastPassError({ reason: "failed" }));
        state.chunks.push(chunk);
        return Effect.succeed({ size, chunks: state.chunks });
      },
    ),
    Effect.flatMap(({ size, chunks }) =>
      Effect.try({
        try: () => {
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        },
        catch: () => new LastPassError({ reason: "failed" }),
      }),
    ),
  );

const run = Effect.fn("LastPass.run")(function* (
  profile: PinnedProfile,
  args: ReadonlyArray<string>,
  maxBytes: number,
  prompt?: PinnedPrompt,
) {
  return yield* Effect.gen(function* () {
    yield* checkProfile(profile);
    if (prompt !== undefined) yield* checkPrompt(prompt);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner
      .spawn(
        ChildProcess.make(profile.binary, args, {
          cwd: profile.directory,
          shell: false,
          extendEnv: false,
          env: {
            LPASS_HOME: profile.directory,
            LANG: "C",
            LC_ALL: "C",
            ...(prompt === undefined
              ? { LPASS_DISABLE_PINENTRY: "1" }
              : {
                  ...prompt.environment,
                  LPASS_PINENTRY: prompt.binary,
                  LPASS_AGENT_TIMEOUT: String(prompt.agentTimeoutSeconds),
                }),
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      )
      .pipe(Effect.mapError(() => new LastPassError({ reason: "executable" })));
    const [stdout, exitCode] = yield* Effect.all(
      [collectOutput(child.stdout, maxBytes), child.exitCode],
      { concurrency: "unbounded" },
    );
    yield* checkProfile(profile);
    if (prompt !== undefined) yield* checkPrompt(prompt);
    return { stdout, exitCode: Number(exitCode) };
  }).pipe(
    Effect.scoped,
    Effect.timeout(prompt === undefined ? "10 seconds" : "90 seconds"),
    Effect.mapError((error) =>
      isLastPassError(error)
        ? error
        : new LastPassError({ reason: prompt === undefined ? "failed" : "interaction" }),
    ),
  );
});

const accountStatus = Effect.fn("LastPass.accountStatus")(function* (profile: PinnedProfile) {
  const result = yield* run(profile, ["status", "--color=never"], 1024);
  if (result.exitCode === 0 && result.stdout === "Logged in as " + profile.account + ".\n")
    return "ready" as const;
  if (result.exitCode === 1 && result.stdout === "Not logged in.\n") return "locked" as const;
  return yield* new LastPassError({
    reason:
      result.exitCode === 0 && result.stdout.startsWith("Logged in as ") ? "account" : "failed",
  });
});

const login = Effect.fn("LastPass.login")(function* (profile: PinnedProfile, prompt: PinnedPrompt) {
  // The CLI owns password/MFA entry through the pinned native helper; T3 never feeds a password.
  const result = yield* run(
    profile,
    ["login", "--color=never", "--", profile.account],
    4096,
    prompt,
  );
  if (result.exitCode !== 0 || (yield* accountStatus(profile)) !== "ready")
    return yield* new LastPassError({ reason: "interaction" });
});

export function makeLastPassDriver(input: LastPassHostPolicy | undefined) {
  const policy = isHostPolicy(input)
    ? Object.freeze({
        ...input,
        profiles: Object.freeze({ ...input.profiles }),
        ...(input.nativePrompt === undefined
          ? {}
          : {
              nativePrompt: Object.freeze({
                ...input.nativePrompt,
                environment: Object.freeze({ ...input.nativePrompt.environment }),
              }),
            }),
      })
    : undefined;

  const prepare = Effect.fn("LastPass.prepare")(function* (config: LastPassConfig) {
    if (policy === undefined) return yield* new LastPassError({ reason: "configuration" });
    const profile = yield* pinProfile(policy, config);
    const version = yield* run(profile, ["--version"], 128);
    if (version.exitCode !== 0 || version.stdout !== "LastPass CLI v" + policy.version + "\n")
      return yield* new LastPassError({ reason: "version" });
    return profile;
  });

  const status = Effect.fn("LastPass.status")(
    function* (config: LastPassConfig) {
      const profile = yield* prepare(config);
      const current = yield* accountStatus(profile);
      return current === "ready" ? ({ status: "ready" } as const) : ({ status: "locked" } as const);
    },
    Effect.catch((error) => Effect.succeed(unavailable(error))),
  );

  const unlock = Effect.fn("LastPass.unlock")(
    function* (config: LastPassConfig) {
      const profile = yield* prepare(config);
      if ((yield* accountStatus(profile)) === "ready") return { status: "ready" } as const;
      const prompt = yield* pinPrompt(policy?.nativePrompt);
      yield* login(profile, prompt);
      return { status: "ready" } as const;
    },
    Effect.catch((error) => Effect.succeed(unavailable(error))),
  );

  const read = Effect.fn("LastPass.read")(function* (
    config: LastPassConfig,
    references: ReadonlyArray<string>,
    allowInteraction: boolean,
  ) {
    const missing = references.map(() => undefined);
    if (references.length === 0) return missing;
    const requested = references.map(parseLastPassReference);
    if (policy === undefined || requested.some((reference) => reference === undefined))
      return missing;
    return yield* Effect.gen(function* () {
      const profile = yield* prepare(config);
      const current = yield* accountStatus(profile);
      const prompt =
        allowInteraction && policy.nativePrompt !== undefined
          ? yield* pinPrompt(policy.nativePrompt)
          : undefined;
      if (current === "locked") {
        if (prompt === undefined) return yield* new LastPassError({ reason: "interaction" });
        yield* login(profile, prompt);
      }
      const values = new Map<string, string | undefined>();
      const itemIds = new Set(
        requested.flatMap((reference) => (reference === undefined ? [] : [reference.id])),
      );
      for (const id of itemIds) {
        // Numeric IDs can fall back to names in lpass. JSON permits exact identity checks;
        // it temporarily contains the whole item inside this adapter.
        const result = yield* run(
          profile,
          ["show", "--sync=no", "--json", "--color=never", "--", id],
          512 * 1024,
          prompt,
        );
        if (result.exitCode !== 0)
          return yield* new LastPassError({
            reason: prompt === undefined ? "failed" : "interaction",
          });
        const decoded = decodeItem(result.stdout);
        const item = Option.isSome(decoded) ? decoded.value[0] : undefined;
        if (item === undefined || item.id !== id)
          return yield* new LastPassError({ reason: "failed" });
        if ((yield* accountStatus(profile)) !== "ready")
          return yield* new LastPassError({ reason: "account" });
        for (let index = 0; index < requested.length; index++) {
          const reference = requested[index];
          if (reference?.id !== id) continue;
          const value = item[reference.field];
          values.set(
            references[index]!,
            value !== undefined && value.trim() !== "" ? value : undefined,
          );
        }
      }
      return references.map((reference) => values.get(reference));
    }).pipe(
      Effect.timeoutOption(allowInteraction ? "2 minutes" : "30 seconds"),
      Effect.map((outcome) => Option.getOrElse(outcome, () => missing)),
      Effect.catch((error) =>
        Effect.logWarning("LastPass secret read was unavailable", { reason: error.reason }).pipe(
          Effect.as(missing),
        ),
      ),
    );
  });

  return defineSecretProviderDriver({
    kind: definition.kind,
    definition,
    read: (config, references) => read(config, references, false),
    readWithInteraction: (config, references) => read(config, references, true),
    status,
    unlock,
  });
}
