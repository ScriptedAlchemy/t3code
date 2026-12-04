import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

it.live("reports a failed app launch and removes its temporary home", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const node = yield* HostProcess.ExecutablePath;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-failure-test-" });
    const executable = path.join(root, "missing-app");
    const child = yield* spawner.spawn(
      ChildProcess.make(
        node,
        [
          path.join(import.meta.dirname, "smoke-desktop-app.ts"),
          "--executable",
          executable,
          "--artifacts-dir",
          path.join(root, "diagnostics"),
        ],
        { env: { TMPDIR: root, TMP: root, TEMP: root }, extendEnv: true },
      ),
    );
    const [stderr, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
      { concurrency: "unbounded" },
    );
    assert.equal(exitCode, 1);
    assert.deepEqual(yield* fs.readDirectory(root), ["diagnostics"]);
    assert.include(stderr, "Desktop launch check failed while launching the app.");
    assert.include(stderr, `spawn ${executable} ENOENT`);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
