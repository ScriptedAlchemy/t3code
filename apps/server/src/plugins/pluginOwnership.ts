import { lock } from "proper-lockfile";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export class PluginOwnershipError extends Schema.TaggedError<PluginOwnershipError>()(
  "PluginOwnershipError",
  { cause: Schema.Defect() },
) {}

export const reservePluginOwnership = Effect.fn("Plugins.reserveOwnership")(function* <
  Owner,
>(input: {
  readonly fileName: string;
  readonly decode: (contents: string) => Effect.Effect<ReadonlyArray<Owner>, Schema.SchemaError>;
  readonly encode: (owners: ReadonlyArray<Owner>) => Effect.Effect<string, Schema.SchemaError>;
  readonly plan: (previous: ReadonlyArray<Owner>) => ReadonlyArray<Owner>;
}) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, input.fileName);
  yield* fs
    .makeDirectory(stateDir, { recursive: true })
    .pipe(Effect.mapError((cause) => new PluginOwnershipError({ cause })));
  return yield* Effect.scoped(
    Effect.gen(function* () {
      let compromised = false;
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            lock(filePath, {
              realpath: false,
              stale: 30_000,
              update: 5_000,
              retries: { retries: 10, factor: 1, minTimeout: 100, maxTimeout: 100 },
              onCompromised: () => {
                compromised = true;
              },
            }),
          catch: (cause) => new PluginOwnershipError({ cause }),
        }),
        (release) => Effect.promise(() => release()).pipe(Effect.ignore({ log: true })),
      );
      const previous = yield* fs.readFileString(filePath).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed("[]"),
        ),
        Effect.mapError((cause) => new PluginOwnershipError({ cause })),
      );
      const retained = yield* input
        .decode(previous)
        .pipe(Effect.mapError((cause) => new PluginOwnershipError({ cause })));
      const owners = yield* Effect.try({
        try: () => input.plan(retained),
        catch: (cause) => new PluginOwnershipError({ cause }),
      });
      const assertLease = () =>
        compromised
          ? Effect.fail(
              new PluginOwnershipError({ cause: new Error("Plugin ownership lease was lost.") }),
            )
          : Effect.void;
      yield* assertLease();
      const encoded = yield* input
        .encode(owners)
        .pipe(Effect.mapError((cause) => new PluginOwnershipError({ cause })));
      const contents = `${encoded}\n`;
      if (contents !== previous) {
        yield* writeFileStringAtomically({ filePath, contents }).pipe(
          Effect.mapError((cause) => new PluginOwnershipError({ cause })),
        );
      }
      yield* assertLease();
      return owners;
    }),
  );
});
