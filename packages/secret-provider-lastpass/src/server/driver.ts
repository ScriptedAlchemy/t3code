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

class LastPassReadError extends Schema.TaggedError<LastPassReadError>()("LastPassReadError", {
  stage: Schema.Literals(["profile", "version", "status", "item", "output"]),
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

interface PinnedProfile {
  readonly binary: string;
  readonly directory: string;
  readonly configuredDirectory: string;
}

const checkProfile = Effect.fn("LastPass.checkProfile")(
  function* (profile: PinnedProfile) {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.realPath(profile.configuredDirectory);
    if (directory !== profile.directory) return yield* new LastPassReadError({ stage: "profile" });
    const names = yield* fs.readDirectory(directory);
    if (
      names.some((name) => name === "env" || name === "plaintext_key" || name.startsWith("alias."))
    ) {
      return yield* new LastPassReadError({ stage: "profile" });
    }
  },
  Effect.mapError(() => new LastPassReadError({ stage: "profile" })),
);

const pinProfile = Effect.fn("LastPass.pinProfile")(
  function* (policy: LastPassHostPolicy, config: LastPassConfig) {
    const configuredDirectory = Object.hasOwn(policy.profiles, config.profile)
      ? policy.profiles[config.profile]
      : undefined;
    if (configuredDirectory === undefined)
      return yield* new LastPassReadError({ stage: "profile" });
    const fs = yield* FileSystem.FileSystem;
    const binary = yield* fs.realPath(policy.binary);
    const directory = yield* fs.realPath(configuredDirectory);
    const binaryInfo = yield* fs.stat(binary);
    const directoryInfo = yield* fs.stat(directory);
    if (binaryInfo.type !== "File" || directoryInfo.type !== "Directory") {
      return yield* new LastPassReadError({ stage: "profile" });
    }
    const profile = { binary, directory, configuredDirectory };
    yield* checkProfile(profile);
    return profile;
  },
  Effect.mapError(() => new LastPassReadError({ stage: "profile" })),
);

const collectOutput = <E>(stream: Stream.Stream<Uint8Array, E>, maxBytes: number) =>
  stream.pipe(
    Stream.runFoldEffect(
      () => ({ size: 0, chunks: [] as Uint8Array[] }),
      (state, chunk) => {
        const size = state.size + chunk.byteLength;
        if (size > maxBytes) return Effect.fail(new LastPassReadError({ stage: "output" }));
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
        catch: () => new LastPassReadError({ stage: "output" }),
      }),
    ),
  );

const run = Effect.fn("LastPass.run")(function* (
  profile: PinnedProfile,
  args: ReadonlyArray<string>,
  stage: "version" | "status" | "item",
  maxBytes: number,
) {
  return yield* Effect.gen(function* () {
    yield* checkProfile(profile);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(profile.binary, args, {
        cwd: profile.directory,
        shell: false,
        extendEnv: false,
        env: {
          LPASS_HOME: profile.directory,
          LPASS_DISABLE_PINENTRY: "1",
          LANG: "C",
          LC_ALL: "C",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [collectOutput(child.stdout, maxBytes), child.exitCode],
      { concurrency: "unbounded" },
    );
    if (Number(exitCode) !== 0) return yield* new LastPassReadError({ stage });
    yield* checkProfile(profile);
    return stdout;
  }).pipe(
    Effect.scoped,
    Effect.timeout("10 seconds"),
    Effect.mapError(() => new LastPassReadError({ stage })),
  );
});

const checkAccount = Effect.fn("LastPass.checkAccount")(function* (
  profile: PinnedProfile,
  account: string,
) {
  const status = yield* run(profile, ["status", "--color=never"], "status", 1024);
  if (status !== `Logged in as ${account}.\n`)
    return yield* new LastPassReadError({ stage: "status" });
});

export function makeLastPassDriver(input: LastPassHostPolicy | undefined) {
  const policy = isHostPolicy(input)
    ? Object.freeze({ ...input, profiles: Object.freeze({ ...input.profiles }) })
    : undefined;
  return defineSecretProviderDriver({
    kind: definition.kind,
    definition,
    read: Effect.fn("LastPass.read")(function* (config, references) {
      const missing = references.map(() => undefined);
      if (references.length === 0) return missing;
      const requested = references.map(parseLastPassReference);
      if (policy === undefined || requested.some((reference) => reference === undefined))
        return missing;
      return yield* Effect.gen(function* () {
        const profile = yield* pinProfile(policy, config);
        const version = yield* run(profile, ["--version"], "version", 128);
        if (version !== `LastPass CLI v${policy.version}\n`)
          return yield* new LastPassReadError({ stage: "version" });
        yield* checkAccount(profile, config.account);
        const values = new Map<string, string | undefined>();
        const itemIds = new Set(
          requested.flatMap((reference) => (reference === undefined ? [] : [reference.id])),
        );
        for (const id of itemIds) {
          // An absent numeric ID falls back to a name in lpass. JSON permits an exact ID check;
          // it temporarily contains the full item, not a field-limited response.
          const output = yield* run(
            profile,
            ["show", "--sync=no", "--json", "--color=never", "--", id],
            "item",
            512 * 1024,
          );
          const decoded = decodeItem(output);
          const item = Option.isSome(decoded) ? decoded.value[0] : undefined;
          if (item === undefined || item.id !== id)
            return yield* new LastPassReadError({ stage: "item" });
          yield* checkAccount(profile, config.account);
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
        Effect.timeoutOption("30 seconds"),
        Effect.map((outcome) => Option.getOrElse(outcome, () => missing)),
        Effect.catch((error) =>
          Effect.logWarning("LastPass secret read was unavailable", { stage: error.stage }).pipe(
            Effect.as(missing),
          ),
        ),
      );
    }),
  });
}
