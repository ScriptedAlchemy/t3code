import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  prepareArtifactSelection,
  readArtifactSelection,
} from "@t3tools/plugin-api/artifact-selection";
import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  awaitCliNotarization,
  signMacArchiveContents,
  stageCliClientAndPlugins,
} from "./build-cli-archive.ts";
import { preparePluginArtifacts } from "./lib/plugin-artifact-staging.ts";

const signedEnv = {
  T3CODE_CLI_MAC_SIGN_IDENTITY: "Developer ID Application: Test (TEAM)",
  APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
  APPLE_API_KEY_ID: "TEST",
  APPLE_API_ISSUER: "issuer",
};

type NotaryReply = { readonly exitCode: number; readonly stdout?: string };

/** Stands in for `xcrun notarytool`, codesign and ditto; records each invocation. */
function stubSpawner(notary: (subcommand: string) => NotaryReply) {
  const calls: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const argv = ChildProcess.isStandardCommand(command)
      ? [command.command, ...command.args.map(String)]
      : [];
    calls.push(argv);
    const reply = argv[1] === "notarytool" ? notary(argv[2] ?? "") : { exitCode: 0 };
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(reply.exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(reply.exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: reply.stdout ? Stream.make(new TextEncoder().encode(reply.stdout)) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return { calls, spawner };
}

const withStubs = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  stub: ReturnType<typeof stubSpawner>,
  env: Record<string, string> = signedEnv,
) =>
  effect.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stub.spawner),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

const makeContent = Effect.fn("test.makeContent")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-notary-" });
  const contentDir = path.join(root, "content");
  yield* fs.makeDirectory(contentDir);
  const executablePath = path.join(contentDir, "t3");
  yield* fs.writeFileString(executablePath, "t3");
  return { root, contentDir, executablePath, submissionFile: path.join(root, "submission") };
});

const notarySubcommands = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((argv) => argv[1] === "notarytool").map((argv) => argv.slice(2));

const makeWebClient = Effect.fn("test.makeWebClient")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = path.join(root, "dist/client");
  yield* fs.makeDirectory(path.join(client, "federation", "old"), { recursive: true });
  yield* fs.writeFileString(path.join(client, "federation", "old", "remoteEntry.js"), "old");
  yield* fs.writeFileString(path.join(client, "index.html"), "<html></html>");
  return client;
});

it.layer(NodeServices.layer)("build-cli-archive plugins", (it) => {
  it.effect("omits stale federation output from an archive without plugins", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, contentDir } = yield* makeContent();
      const webClient = yield* makeWebClient(root);
      yield* stageCliClientAndPlugins({
        webClient,
        contentDir,
        platform: "mac",
        arch: "arm64",
      }).pipe(Effect.provideService(HostProcess.Environment, {}));
      assert.isTrue(yield* fs.exists(path.join(contentDir, "client", "index.html")));
      assert.isFalse(yield* fs.exists(path.join(contentDir, "client", "federation")));
      assert.isFalse(yield* fs.exists(path.join(contentDir, "plugin-artifacts")));
    }).pipe(Effect.scoped),
  );

  it.effect("stages the locked store and browser files for the selected target", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, contentDir } = yield* makeContent();
      const webClient = yield* makeWebClient(root);
      const inputStore = path.join(root, "input-store");
      const source = path.join(root, "input-files");
      const manifest = JSON.stringify({
        metaData: { remoteEntry: { path: "", name: "remoteEntry.js" } },
      });
      for (const target of ["node", "web"]) {
        const directory = path.join(source, target);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "mf-manifest.json"), manifest);
        yield* fs.writeFileString(path.join(directory, "remoteEntry.js"), target);
      }
      const { release, lock } = yield* Effect.promise(() =>
        preparePluginArtifacts({
          release: threadContextRelease("https://example.test/mf-manifest.json"),
          files: source,
          store: inputStore,
          platforms: ["darwin"],
          architectures: ["arm64"],
          targets: { node: "node/mf-manifest.json", web: "web/mf-manifest.json" },
        }),
      );
      const selection = yield* prepareArtifactSelection(
        {
          T3CODE_FEATURE_PLUGINS: JSON.stringify({
            format: 1,
            plugins: [{ enabled: true, release }],
          }),
        },
        lock,
      );
      yield* fs.writeFileString(path.join(inputStore, "lock.json"), canonicalArtifactJson(lock));
      yield* fs.writeFileString(
        path.join(inputStore, "selection.json"),
        canonicalArtifactJson(selection),
      );

      const otherTarget = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-plugin-target-" });
      const stage = (target: string, arch: "arm64" | "x64") =>
        stageCliClientAndPlugins({ webClient, contentDir: target, platform: "mac", arch }).pipe(
          Effect.provideService(HostProcess.Environment, {
            T3CODE_PLUGIN_ARTIFACT_STORE: inputStore,
          }),
        );
      assert.equal(
        (yield* stage(otherTarget, "x64").pipe(Effect.flip))._tag,
        "CliArchivePluginStagingError",
      );
      yield* stage(contentDir, "arm64");

      const outputStore = path.join(contentDir, "plugin-artifacts");
      const digest = lock.plugins[0]!.inventorySha256;
      const federation = path.join(contentDir, "client", "federation");
      const browserRoot = path.join(federation, "installed", digest);
      assert.deepEqual(yield* fs.readDirectory(federation), ["installed"]);
      assert.deepEqual(yield* fs.readDirectory(browserRoot), ["web"]);
      assert.equal(
        yield* fs.readFileString(path.join(browserRoot, "web", "remoteEntry.js")),
        "web",
      );
      assert.equal(
        yield* fs.readFileString(
          path.join(outputStore, "installed", digest, "files", "node", "remoteEntry.js"),
        ),
        "node",
      );
      assert.deepEqual(yield* readArtifactSelection(outputStore), selection.environment);

      yield* fs.writeFileString(path.join(outputStore, "lock.json"), '{"format":1,"plugins":[]}');
      assert.equal(
        (yield* readArtifactSelection(outputStore).pipe(Effect.flip))._tag,
        "PluginArtifactSelectionError",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
  );
});

it.layer(NodeServices.layer)("build-cli-archive notarization", (it) => {
  it.effect("signs CLI libraries and preserves inventory-pinned plugin libraries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const content = yield* makeContent();
      const plugin = path.join(content.contentDir, "plugin-artifacts", "addon.node");
      const browser = path.join(content.contentDir, "client/federation/installed", "asset.node");
      const bundled = path.join(content.contentDir, "addon.node");
      for (const artifact of [plugin, browser]) {
        yield* fs.makeDirectory(path.dirname(artifact), { recursive: true });
        yield* fs.writeFileString(artifact, "locked bytes");
      }
      yield* fs.writeFileString(bundled, "CLI library");
      const stub = stubSpawner(() => ({ exitCode: 0 }));
      yield* withStubs(
        signMacArchiveContents({
          repoRoot: content.root,
          contentDir: content.contentDir,
          executablePath: content.executablePath,
          notarySubmissionFile: Option.none(),
        }),
        stub,
        {},
      );
      const signed = stub.calls
        .filter(([command]) => command === "codesign")
        .map((call) => call.at(-1));
      assert.sameMembers(signed, [bundled, content.executablePath]);
    }).pipe(Effect.scoped),
  );

  it.effect("records a deferred submission without waiting, then gates on Accepted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Apple documents id and path for an unwaited submit; a pending status must not fail it.
      for (const submitted of [
        '{"id":"new-id","message":"Successfully uploaded file","path":"t3.zip"}',
        '{"id":"new-id","status":"In Progress"}',
      ]) {
        const content = yield* makeContent();
        yield* fs.writeFileString(content.submissionFile, "stale-id");
        const stub = stubSpawner((subcommand) =>
          subcommand === "submit"
            ? { exitCode: 0, stdout: submitted }
            : { exitCode: 0, stdout: '{"id":"new-id","status":"Accepted"}' },
        );

        yield* withStubs(
          signMacArchiveContents({
            repoRoot: content.root,
            contentDir: content.contentDir,
            executablePath: content.executablePath,
            notarySubmissionFile: Option.some(content.submissionFile),
          }),
          stub,
        );
        assert.equal(yield* fs.readFileString(content.submissionFile), "new-id");
        const [submit] = notarySubcommands(stub.calls);
        assert.equal(submit?.[0], "submit");
        assert.isFalse(submit?.includes("--wait"));

        yield* withStubs(awaitCliNotarization(content.submissionFile), stub);
        assert.deepEqual(notarySubcommands(stub.calls)[1]?.slice(0, 2), ["wait", "new-id"]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails the gate unless Apple accepted the submission", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cases: ReadonlyArray<{
        readonly name: string;
        readonly wait: NotaryReply;
        readonly submitted?: boolean;
        readonly env?: Record<string, string>;
        readonly error: string | undefined;
        readonly fetchesLog?: boolean;
      }> = [
        {
          name: "invalid",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "rejected with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Rejected"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "still in progress",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "still in progress with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "notarytool failed",
          wait: { exitCode: 69 },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "no status",
          wait: { exitCode: 0, stdout: '{"id":"sub"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "accepted with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Accepted"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "submission missing",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          submitted: false,
          error: "CliArchiveInputMissingError",
        },
        {
          name: "submission without credentials",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          env: { T3CODE_CLI_MAC_SIGN_IDENTITY: signedEnv.T3CODE_CLI_MAC_SIGN_IDENTITY },
          error: "CliArchiveInputMissingError",
        },
        {
          name: "notarization not configured",
          wait: { exitCode: 0 },
          submitted: false,
          env: {},
          error: undefined,
        },
      ];
      for (const testCase of cases) {
        const content = yield* makeContent();
        if (testCase.submitted !== false) yield* fs.writeFileString(content.submissionFile, "sub");
        const stub = stubSpawner(() => testCase.wait);
        const exit = yield* withStubs(
          awaitCliNotarization(content.submissionFile),
          stub,
          testCase.env,
        ).pipe(Effect.flip, Effect.option);
        assert.equal(Option.getOrUndefined(exit)?._tag, testCase.error, testCase.name);
        assert.equal(
          notarySubcommands(stub.calls).some((argv) => argv[0] === "log"),
          testCase.fetchesLog ?? false,
          testCase.name,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails a standalone build whose waited submission is not Accepted", () =>
    Effect.gen(function* () {
      const content = yield* makeContent();
      const stub = stubSpawner(() => ({ exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' }));
      const error = yield* withStubs(
        signMacArchiveContents({
          repoRoot: content.root,
          contentDir: content.contentDir,
          executablePath: content.executablePath,
          notarySubmissionFile: Option.none(),
        }),
        stub,
      ).pipe(Effect.flip);
      assert.equal(error._tag, "CliArchiveNotarizationRejectedError");
      assert.isTrue(notarySubcommands(stub.calls)[0]?.includes("--wait"));
    }).pipe(Effect.scoped),
  );
});
