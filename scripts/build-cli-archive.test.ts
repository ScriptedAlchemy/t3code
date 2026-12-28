import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import {
  FEATURE_COMPANION_MANIFEST,
  readPinnedCompanionVariant,
  verifyCompanionArtifact,
} from "@t3tools/plugin-api/feature-installation";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { writeCompanion } from "../apps/server/src/plugins/featureCompanionFixture.ts";
import {
  awaitCliNotarization,
  signMacArchiveContents,
  stageFeatureCompanions,
  stageWebClient,
  writeCliTarball,
  writeLinuxCliArchive,
} from "./build-cli-archive.ts";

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

it.layer(NodeServices.layer)("build-cli-archive notarization", (it) => {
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

// Control fixture: a darwin/arm64 companion. No shipped platform is exercised here.
const makeCompanion = Effect.fn("test.makeCompanion")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-companion-" });
  const source = path.join(root, "release");
  const companion = yield* writeCompanion(source);
  const contentDir = path.join(root, "content");
  yield* fs.makeDirectory(contentDir);
  return { ...companion, root, source, contentDir };
});

/** Re-pins the control fixture with its worker declared executable, beside 0o444 assets. */
const declareExecutableWorker = Effect.fn("test.declareExecutableWorker")(function* (
  companion: Effect.Success<ReturnType<typeof makeCompanion>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha256 = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes);
  const inventory = JSON.parse(
    yield* fs.readFileString(path.join(companion.artifact, "inventory.json")),
  );
  for (const file of inventory.files) {
    if (file.path.endsWith("/engine.mjs")) file.mode = 0o555;
  }
  const inventoryBytes = new TextEncoder().encode(canonicalizeJson(inventory));
  const inventorySha256 = yield* sha256(inventoryBytes);
  const artifact = path.join(path.dirname(companion.artifact), inventorySha256);
  yield* fs.rename(companion.artifact, artifact);
  yield* fs.chmod(path.join(artifact, "files", companion.resources, "engine.mjs"), 0o755);
  yield* fs.writeFile(path.join(artifact, "inventory.json"), inventoryBytes);
  const manifestPath = path.join(companion.source, FEATURE_COMPANION_MANIFEST);
  const manifest = JSON.parse(yield* fs.readFileString(manifestPath));
  const variant = manifest.variants[0];
  variant.inventorySha256 = inventorySha256;
  variant.release.artifacts.web.entry = variant.release.artifacts.web.entry.replace(
    companion.inventorySha256,
    inventorySha256,
  );
  const manifestBytes = new TextEncoder().encode(canonicalizeJson(manifest));
  yield* fs.writeFile(manifestPath, manifestBytes);
  const declared = new Map<string, number>(
    inventory.files.map((file: { path: string; mode: number }) => [file.path, file.mode]),
  );
  return { ...companion, artifact, inventorySha256, pin: yield* sha256(manifestBytes), declared };
});

/** Every member and its mode as a portable extractor sees them; Apple's tar hides `._` members. */
function tarMembers(gzipped: Uint8Array) {
  const tar = NodeZlib.gunzipSync(gzipped);
  const field = (start: number, length: number) =>
    tar
      .subarray(start, start + length)
      .toString("utf8")
      .replace(/\0.*$/s, "");
  const members = new Map<string, number>();
  // bsdtar carries long paths in pax headers, GNU tar in long-name records.
  let longPath: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length && tar[offset] !== 0;) {
    const size = Number.parseInt(field(offset + 124, 12).trim() || "0", 8);
    const type = field(offset + 156, 1);
    const body = tar.subarray(offset + 512, offset + 512 + size).toString("utf8");
    if (type === "x") {
      longPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body)?.[1];
    } else if (type === "L") {
      longPath = body.replace(/\0.*$/s, "");
    } else if (type !== "g") {
      const prefix = field(offset + 345, 155);
      const name = longPath ?? (prefix ? `${prefix}/${field(offset, 100)}` : field(offset, 100));
      members.set(name.replace(/\/$/, ""), Number.parseInt(field(offset + 100, 8).trim(), 8));
      longPath = undefined;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return members;
}

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "build-cli-archive feature companions",
  (it) => {
    it.effect("packages only the pinned variant for the archive target", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const companion = yield* makeCompanion();
        const sourceEngine = path.join(
          companion.artifact,
          "files",
          companion.resources,
          "engine.mjs",
        );
        yield* fs.chmod(sourceEngine, 0o644);
        // An unreferenced store entry must not ride along with the verified variant.
        const decoy = path.join(companion.source, "plugin-artifacts", "installed", "f".repeat(64));
        yield* fs.makeDirectory(decoy, { recursive: true });
        yield* fs.writeFileString(path.join(decoy, "inventory.json"), "{}");

        yield* stageFeatureCompanions({
          contentDir: companion.contentDir,
          platform: "mac",
          arch: "arm64",
          companions: [{ source: companion.source, manifestSha256: companion.pin }],
        });

        const packaged = path.join(companion.contentDir, "feature-companions", companion.pin);
        const installed = path.join(packaged, "plugin-artifacts", "installed");
        assert.deepEqual(yield* fs.readDirectory(installed), [companion.inventorySha256]);
        const manifest = yield* fs.readFile(path.join(packaged, FEATURE_COMPANION_MANIFEST));
        const variant = yield* readPinnedCompanionVariant(manifest, companion.pin).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Architecture, "arm64"),
        );
        const artifact = yield* verifyCompanionArtifact(
          path.join(installed, companion.inventorySha256),
          variant,
        );
        assert.isDefined(artifact.resourceRoot);
        const engine = path.join(
          artifact.resourceRoot!,
          path.relative("resources", companion.resources),
          "engine.mjs",
        );
        assert.equal(Number((yield* fs.stat(engine)).mode) & 0o777, 0o444);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a wrong target, pin or damaged file and pairs every pin", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const companion = yield* makeCompanion();
        const stage = (
          input: Partial<Parameters<typeof stageFeatureCompanions>[0]> & {
            readonly manifestSha256?: string;
          },
        ) =>
          stageFeatureCompanions({
            contentDir: companion.contentDir,
            platform: input.platform ?? "mac",
            arch: input.arch ?? "arm64",
            companions: input.companions ?? [
              {
                source: companion.source,
                manifestSha256: input.manifestSha256 ?? companion.pin,
              },
            ],
          }).pipe(Effect.flip);

        for (const [platform, arch] of [
          ["linux", "x64"],
          ["mac", "x64"],
          ["win", "arm64"],
        ] as const) {
          const error = yield* stage({ platform, arch });
          assert.equal(error._tag, "CliArchiveFeatureCompanionError");
          assert.include(error.message, "No companion variant supports");
        }
        const wrongPin = yield* stage({ manifestSha256: "0".repeat(64) });
        assert.include(wrongPin.message, "differs from the trusted pin");
        assert.isFalse(yield* fs.exists(path.join(companion.contentDir, "feature-companions")));

        const twice = yield* stage({
          companions: [
            { source: companion.source, manifestSha256: companion.pin },
            { source: companion.source, manifestSha256: companion.pin },
          ],
        });
        assert.include(twice.message, "passed twice");

        const engine = path.join(companion.artifact, "files", companion.resources, "engine.mjs");
        yield* fs.writeFileString(engine, "export {}");
        yield* fs.remove(path.join(companion.contentDir, "feature-companions"), {
          recursive: true,
        });
        const damaged = yield* stage({});
        assert.equal(damaged._tag, "CliArchiveFeatureCompanionError");
        assert.isFalse(
          yield* fs.exists(path.join(companion.contentDir, "feature-companions", companion.pin)),
        );
      }).pipe(Effect.scoped),
    );

    const usesZip = HostProcess.Platform.defaultValue() === "win32";
    it.effect.skipIf(usesZip)("archives declared companion modes and no AppleDouble members", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const companion = yield* declareExecutableWorker(yield* makeCompanion());
        // A release machine's umask must not change the modes the inventory pins.
        yield* Effect.acquireRelease(
          Effect.sync(() => process.umask(0o077)),
          (previous) => Effect.sync(() => process.umask(previous)),
        );
        yield* stageFeatureCompanions({
          contentDir: companion.contentDir,
          platform: "mac",
          arch: "arm64",
          companions: [{ source: companion.source, manifestSha256: companion.pin }],
        });
        const packaged = path.join("content", "feature-companions", companion.pin);
        const artifact = path.join(packaged, "plugin-artifacts", "installed");
        const files = path.join(artifact, companion.inventorySha256, "files");
        const mac = (yield* HostProcess.Platform) === "darwin";
        if (mac) {
          // Stands in for com.apple.provenance, which macOS adds to files written by the build.
          yield* spawner.string(
            ChildProcess.make("xattr", ["-w", "com.example.t3", "fixture", files], {
              cwd: companion.root,
            }),
          );
        }
        const archivePath = path.join(companion.root, "t3.tar.gz");
        const writeArchive = mac ? writeCliTarball : writeLinuxCliArchive;
        yield* writeArchive({ stageRoot: companion.root, stem: "content", archivePath });

        const members = tarMembers(yield* fs.readFile(archivePath));
        const sidecars = [...members.keys()].filter((name) => path.basename(name).startsWith("._"));
        assert.deepEqual(sidecars, []);
        const modes = (entries: Iterable<string>) =>
          new Map([...entries].map((entry) => [entry, (members.get(entry) ?? 0) & 0o7777]));
        const expected = new Map([
          ...[...companion.declared].map(([file, mode]) => [path.join(files, file), mode] as const),
          [path.join(artifact, companion.inventorySha256, "inventory.json"), 0o444],
          [path.join(packaged, FEATURE_COMPANION_MANIFEST), 0o444],
        ]);
        assert.include([...companion.declared.values()], 0o555);
        assert.deepEqual(modes(expected.keys()), expected);
      }).pipe(Effect.scoped),
    );

    it.effect("archives only the T3 API from federation output", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-web-" });
        const source = path.join(root, "client");
        yield* fs.makeDirectory(path.join(source, "assets"), { recursive: true });
        yield* fs.makeDirectory(path.join(source, "federation", "fixture"), { recursive: true });
        yield* fs.writeFileString(path.join(source, "index.html"), "app");
        yield* fs.writeFileString(path.join(source, "assets", "app.js"), "app");
        yield* fs.writeFileString(path.join(source, "assets", "app.js.map"), "map");
        yield* fs.writeFileString(path.join(source, "federation", "fixture", "entry.js"), "x");
        const manifest = path.join("federation", "t3_api", "web", "mf-manifest.json");
        yield* fs.makeDirectory(path.dirname(path.join(source, manifest)), { recursive: true });
        yield* fs.writeFileString(path.join(source, manifest), "{}");

        const target = path.join(root, "staged");
        yield* stageWebClient(source, target);
        assert.deepEqual((yield* fs.readDirectory(target)).toSorted(), [
          "assets",
          "federation",
          "index.html",
        ]);
        assert.deepEqual(yield* fs.readDirectory(path.join(target, "federation")), ["t3_api"]);
        assert.isTrue(yield* fs.exists(path.join(target, manifest)));
        assert.deepEqual(yield* fs.readDirectory(path.join(target, "assets")), ["app.js"]);
      }).pipe(Effect.scoped),
    );

    it.effect("does not re-sign native files inside packaged companions", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const content = yield* makeContent();
        const companionAddon = path.join(content.contentDir, "feature-companions", "a", "x.node");
        const runtimeAddon = path.join(content.contentDir, "node_modules", "y.node");
        for (const file of [companionAddon, runtimeAddon]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "addon");
        }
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
          .filter((argv) => argv[0] === "codesign")
          .map((argv) => argv.at(-1));
        assert.deepEqual(signed, [runtimeAddon, content.executablePath]);
      }).pipe(Effect.scoped),
    );
  },
);
