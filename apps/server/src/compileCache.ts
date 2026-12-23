import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { compileCacheNeedsWarmUp } from "./cliCompileCache.ts";

/** Caches this build's compiled modules for the next start, from a process that serves nobody. */
export const warmCompileCache = Effect.gen(function* () {
  if (!compileCacheNeedsWarmUp()) return;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // In a bundle import.meta.url is beside bin.mjs; development uses this source module.
  const entry = yield* path.fromFileUrl(
    new URL(import.meta.url.endsWith(".ts") ? "./bin.ts" : "./bin.mjs", import.meta.url),
  );
  const child = yield* spawner.spawn(
    ChildProcess.make(
      yield* HostProcess.ExecutablePath,
      [
        // The desktop picks its cache folder in a script it passes with --require.
        ...((yield* HostProcess.IsExecutable) ? [] : [...process.execArgv, entry]),
        "__warm-compile-cache",
      ],
      {
        env: { ...(yield* HostProcess.Environment), ELECTRON_RUN_AS_NODE: "1" },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        // Loaded modules handle SIGTERM, which would hold up shutdown. Entries are written atomically.
        killSignal: "SIGKILL",
      },
    ),
  );
  yield* child.exitCode;
}).pipe(Effect.scoped, Effect.ignoreCause);
