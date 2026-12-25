import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { compileCacheMarker, WARM_UP_GAVE_UP } from "./cliCompileCache.ts";

/** Caches this build's compiled modules for the next start, from a process that serves nobody. */
export const warmCompileCache = Effect.gen(function* () {
  const marker = compileCacheMarker();
  if (marker === undefined) return;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // In a bundle import.meta.url is beside bin.mjs; development uses this source module.
  const entry = yield* path.fromFileUrl(
    new URL(import.meta.url.endsWith(".ts") ? "./bin.ts" : "./bin.mjs", import.meta.url),
  );
  // Own the staging folder outside the child so even SIGKILL removes unfinished writes.
  const fs = yield* FileSystem.FileSystem;
  const parent = path.dirname(path.dirname(marker));
  yield* fs.makeDirectory(parent, { recursive: true });
  const staging = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: "warm-" });
  const child = yield* spawner.spawn(
    ChildProcess.make(
      yield* HostProcess.ExecutablePath,
      [
        // The desktop picks its cache folder in a script it passes with --require.
        ...((yield* HostProcess.IsExecutable) ? [] : [...process.execArgv, entry]),
        "__warm-compile-cache",
        staging,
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
  if ((yield* child.exitCode) === WARM_UP_GAVE_UP) {
    yield* Effect.logWarning(
      "Node's compile cache does not hold the expected files. This build will start without it.",
      { marker },
    );
  }
}).pipe(Effect.scoped, Effect.ignoreCause);
