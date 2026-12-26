import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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

it.live(
  "isolates local and macOS CI launches from the user's keychain and home unless explicitly disabled",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const node = yield* HostProcess.ExecutablePath;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-isolation-test-" });
      const userHome = path.join(root, "user-home");
      // Stands in for the app: records how it was launched, then exits before DevTools opens.
      const app = path.join(root, "app.mjs");
      const record = path.join(root, "launch.json");
      yield* fs.writeFileString(
        app,
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.HOME, fixedHome: process.env.CFFIXED_USER_HOME }));`,
      );
      const launch = Effect.fnUntraced(function* (ci: string, flags: ReadonlyArray<string>) {
        const child = yield* spawner.spawn(
          ChildProcess.make(
            node,
            [
              path.join(import.meta.dirname, "smoke-desktop-app.ts"),
              "--executable",
              node,
              "--app",
              app,
              "--artifacts-dir",
              path.join(root, "diagnostics"),
              ...flags,
            ],
            {
              env: {
                CI: ci,
                HOME: userHome,
                CFFIXED_USER_HOME: userHome,
                TMPDIR: root,
                TMP: root,
                TEMP: root,
              },
              extendEnv: true,
              stdout: "ignore",
              stderr: "ignore",
            },
          ),
        );
        assert.equal(yield* child.exitCode, 1);
        const launched = JSON.parse(yield* fs.readFileString(record));
        yield* fs.remove(record);
        assert.equal(launched.fixedHome, launched.home);
        return {
          mockKeychain: launched.args.includes("--use-mock-keychain"),
          userHome: launched.home === userHome,
        };
      });
      const isolated = { mockKeychain: true, userHome: false };
      const real = { mockKeychain: false, userHome: true };
      assert.deepEqual(yield* launch("", []), isolated);
      const platform = yield* HostProcess.Platform;
      assert.deepEqual(yield* launch("true", []), platform === "darwin" ? isolated : real);
      assert.deepEqual(yield* launch("true", ["--isolated"]), isolated);
      assert.deepEqual(yield* launch("", ["--no-isolated"]), real);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
