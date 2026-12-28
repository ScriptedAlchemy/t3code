import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expandFeatureWorkerResource } from "@t3tools/plugin-api/feature-installation";
import type {
  FeatureProjectWorker,
  FeatureProjectWorkerDeclaration,
  FeatureProjectWorkerResource,
} from "@t3tools/plugin-api/feature-project-workers";
import {
  FeatureResourceError,
  featureResourceDirectory,
} from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as Resources from "./FeatureWorkerResources.ts";
import * as Staging from "./FeatureWorkerStaging.ts";

const identity = { pluginId: "test/worker-resources", releaseId: "one", hostApiVersion: "1" };
const services = Layer.merge(NodeServices.layer, NodeCrypto.layerDigest);
const encoder = new TextEncoder();
const echo = [
  'let text = "";',
  "for await (const chunk of process.stdin) text += chunk;",
  "const { ELECTRON_RUN_AS_NODE, SystemRoot, PATH } = process.env;",
  "console.log(JSON.stringify({ ...JSON.parse(text), cwd: process.cwd(), env: { ELECTRON_RUN_AS_NODE, SystemRoot, PATH } }));",
].join("\n");
const query = [
  'import { createInterface } from "node:readline";',
  "let envelope;",
  "for await (const line of createInterface({ input: process.stdin })) {",
  "  if (!envelope) { envelope = JSON.parse(line); continue; }",
  "  console.log(JSON.stringify({ input: JSON.parse(line), launchInput: envelope.input }));",
  "}",
].join("\n");
const hangs = [
  'process.on("SIGTERM", () => {});',
  "process.stdin.resume();",
  "console.log(JSON.stringify(process.pid));",
  "setInterval(() => {}, 1000);",
].join("\n");
const printsOwnPath = [
  "#!/bin/sh",
  "while read -r _; do :; done",
  `printf '"%s"\\n' "$0"`,
  "",
].join("\n");
const pidFromFrame = Schema.decodeUnknownSync(Schema.Int);
const noSpace = PlatformError.systemError({
  _tag: "WriteZero",
  module: "FileSystem",
  method: "open",
});
const signalExistence = (pid: number) => process.kill(pid, 0);

const setup = Effect.fn("FeatureWorkerResources.test.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const staging = path.join(root, Staging.workerStagingRootName);
  const releases = path.join(root, featureResourceDirectory(identity.pluginId, identity.releaseId));
  yield* fs.makeDirectory(releases, { recursive: true });
  const sha = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes);
  const worker: FeatureProjectWorker["Service"] = {
    project: {
      environmentId: EnvironmentId.make("test-env"),
      projectId: ProjectId.make("test-project"),
      title: "Test Project",
      workspaceRoot: root,
      archived: false,
      repositories: [],
    },
    workerId: "test-worker",
    generation: "test-generation",
    cache: { directory: root, revision: "test-revision", retention: "derived" },
    worktrees: () => Effect.succeed({ complete: true, items: [] }),
  };
  const add = Effect.fn("FeatureWorkerResources.test.add")(function* (
    localId: string,
    filename: string,
    contents: string | Uint8Array,
    overrides: Partial<FeatureProjectWorkerResource> = {},
  ) {
    const bytes = typeof contents === "string" ? encoder.encode(contents) : contents;
    yield* fs.writeFile(path.join(releases, filename), bytes);
    return {
      localId,
      kind: "node-worker",
      path: filename,
      sha256: yield* sha(bytes),
      size: bytes.length,
      platforms: ["linux", "darwin", "win32"],
      architectures: ["x64", "arm64"],
      maxInputBytes: 4096,
      maxFrameBytes: 4096,
      ...overrides,
    } satisfies FeatureProjectWorkerResource;
  });
  const prepare = Effect.fn("FeatureWorkerResources.test.prepare")(
    function* (resources: NonNullable<FeatureProjectWorkerDeclaration["resources"]>) {
      const service = yield* Resources.FeatureWorkerResources;
      return yield* service.prepare(identity, { localId: "index", version: 1, resources }, root);
    },
    Effect.provide(Resources.layer),
    Effect.provideService(Staging.TemporaryDirectory, root),
  );
  return { fs, path, sha, root, staging, releases, worker, add, prepare };
});

const live = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof services> | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(services));

describe("verified project worker resources", () => {
  it.live("expands verified gzip read-only and cleans up when the prepare scope closes", () =>
    live(
      Effect.gen(function* () {
        const { fs, path, sha, staging, worker, add, prepare } = yield* setup();
        const bytes = encoder.encode("expanded addon fixture");
        const gzip = yield* add("addon", "engine.node.gz", NodeZlib.gzipSync(bytes), {
          kind: "data",
          gzip: { size: bytes.length, sha256: yield* sha(bytes) },
        });
        const owner = yield* Effect.scope;
        const prepareScope = yield* Scope.fork(owner);
        const prepared = yield* prepare([gzip]).pipe(Scope.provide(prepareScope));
        const resources = prepared.bind(worker, () => true, owner);
        const data = yield* resources.dataPath("addon");
        expect(path.basename(data)).toBe("engine.node");
        expect(yield* fs.readFileString(data)).toBe("expanded addon fixture");
        if (!(yield* HostProcess.isWindows)) {
          expect((yield* fs.stat(data)).mode & 0o777).toBe(0o400);
          expect((yield* fs.stat(staging)).mode & 0o777).toBe(0o700);
        }
        yield* Scope.close(prepareScope, Exit.void);
        expect(yield* fs.readDirectory(staging)).toEqual([]);
        expect((yield* resources.dataPath("addon").pipe(Effect.flip)).code).toBe("stale");
      }),
    ),
  );

  describe.skipIf(HostProcess.Platform.defaultValue() !== "darwin")("native code on macOS", () => {
    const setupEngine = Effect.fn("FeatureWorkerResources.test.setupEngine")(function* () {
      const { fs, path, sha, root, staging, worker, add, prepare } = yield* setup();
      const { stateDir } = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(root, root)),
      );
      const kept = path.join(stateDir, "plugin-worker-stages");
      const engine = Effect.fnUntraced(function* (text: string) {
        const bytes = encoder.encode(text);
        return yield* add("addon", "engine.node.gz", NodeZlib.gzipSync(bytes), {
          kind: "data",
          gzip: { size: bytes.length, sha256: yield* sha(bytes) },
        });
      });
      /** One server start: returns the engine path, which stays in use until the scope closes. */
      const start = Effect.fnUntraced(
        function* (resource: FeatureProjectWorkerResource) {
          const prepared = yield* prepare([resource]);
          return yield* prepared.bind(worker, () => true, yield* Effect.scope).dataPath("addon");
        },
        Effect.provide(ServerConfig.layerTest(root, root)),
      );
      return { fs, path, root, staging, kept, engine, start };
    });

    it.live("reuses one verified engine and rewrites anything altered or updated", () =>
      live(
        Effect.gen(function* () {
          const { fs, path, root, kept, engine, start } = yield* setupEngine();
          let resource = yield* engine("engine one");
          const file = yield* Effect.scoped(start(resource));
          expect(file.startsWith(kept + path.sep)).toBe(true);
          const restart = Effect.fnUntraced(function* (text: string) {
            expect(yield* Effect.scoped(start(resource))).toBe(file);
            expect(yield* fs.readFileString(file)).toBe(text);
            expect((yield* fs.stat(file)).mode & 0o7777).toBe(0o400);
            expect((yield* fs.stat(kept)).mode & 0o7777).toBe(0o700);
            expect(yield* fs.readDirectory(path.dirname(file))).toEqual(["engine.node"]);
            return (yield* fs.stat(file)).ino;
          });
          let current = (yield* fs.stat(file)).ino;
          expect(yield* restart("engine one")).toEqual(current);

          const outside = path.join(root, "outside");
          yield* fs.writeFileString(outside, "engine one", { mode: 0o400 });
          const alterations = [
            fs
              .chmod(file, 0o600)
              .pipe(
                Effect.andThen(fs.writeFileString(file, "engine bad")),
                Effect.andThen(fs.chmod(file, 0o400)),
              ),
            fs.chmod(file, 0o600),
            // A crash while writing leaves a short file.
            fs.remove(file).pipe(Effect.andThen(fs.writeFileString(file, "eng", { mode: 0o400 }))),
            fs.remove(file),
            fs.remove(file).pipe(Effect.andThen(fs.symlink(outside, file))),
            fs.writeFileString(path.join(path.dirname(file), "package.json"), "{}"),
          ];
          for (const alter of alterations) {
            yield* alter;
            const replaced = yield* restart("engine one");
            expect(replaced).not.toEqual(current);
            current = replaced;
          }
          resource = yield* engine("engine two");
          yield* restart("engine two");
        }),
      ),
    );

    it.live.each(["full disk", "unwritable folder"] as const)(
      "stages as before on a %s",
      (problem) =>
        live(
          Effect.gen(function* () {
            const { fs, path, staging, kept, engine, start } = yield* setupEngine();
            const resource = yield* engine("engine one");
            yield* fs.makeDirectory(kept, { recursive: true, mode: 0o700 });
            if (problem === "unwritable folder") yield* fs.chmod(kept, 0o500);
            const file = yield* start(resource).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                // The disk fills up after the first bytes of the engine.
                open: (filename, options) =>
                  problem === "full disk" && filename.startsWith(kept)
                    ? fs.writeFileString(filename, "eng").pipe(Effect.andThen(Effect.fail(noSpace)))
                    : fs.open(filename, options),
              }),
            );
            expect(file.startsWith(staging + path.sep)).toBe(true);
            expect(yield* fs.readFileString(file)).toBe("engine one");
            const left = yield* fs.readDirectory(kept, { recursive: true });
            expect(left.filter((name) => name.includes("engine"))).toEqual([]);
            yield* fs.chmod(kept, 0o700);
          }),
        ),
    );

    it.live("removes an unused engine but never one that a running server uses", () =>
      live(
        Effect.gen(function* () {
          const { fs, path, staging, kept, engine, start } = yield* setupEngine();
          // The real `tmutil` takes ten seconds.
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const commands: ChildProcess.Command[] = [];
          const maintain = Staging.maintainKeptStages(kept).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
              ...spawner,
              exitCode: (command) => {
                commands.push(command);
                return Effect.succeed(ChildProcessSpawner.ExitCode(0));
              },
            }),
          );
          const running = yield* Scope.fork(yield* Effect.scope);
          const file = yield* start(yield* engine("engine one")).pipe(Scope.provide(running));
          const stage = path.dirname(path.dirname(file));
          const updated = yield* engine("engine two");
          const other = yield* start(updated);
          expect(other.startsWith(staging + path.sep)).toBe(true);
          expect(yield* fs.readFileString(other)).toBe("engine two");
          yield* maintain;
          expect(yield* fs.readFileString(file)).toBe("engine one");

          yield* Scope.close(running, Exit.void);
          yield* maintain;
          expect(yield* fs.readDirectory(stage)).toEqual([]);
          // A plugin that starts after the cleanup gets its engine back.
          expect(yield* start(updated)).toBe(file);
          expect(yield* fs.readFileString(file)).toBe("engine two");
          expect(commands[0]).toMatchObject({
            command: "/usr/bin/tmutil",
            args: ["addexclusion", kept],
          });
        }),
      ),
    );
  });

  it.live("stages a large engine without handing it to the system in one write", () =>
    live(
      Effect.gen(function* () {
        const { fs, sha, worker, add, prepare } = yield* setup();
        const bytes = new Uint8Array(3 * 1024 * 1024 + 7).map((_, index) => index % 251);
        const gzip = yield* add("addon", "engine.node.gz", NodeZlib.gzipSync(bytes), {
          kind: "data",
          gzip: { size: bytes.length, sha256: yield* sha(bytes) },
        });
        const whole: number[] = [];
        const prepared = yield* prepare([gzip]).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFile: (filename, contents, options) => {
              whole.push(contents.length);
              return fs.writeFile(filename, contents, options);
            },
          }),
        );
        const resources = prepared.bind(worker, () => true, yield* Effect.scope);
        const staged = yield* fs.readFile(yield* resources.dataPath("addon"));
        expect(yield* sha(staged)).toBe(yield* sha(bytes));
        expect(Math.max(0, ...whole)).toBeLessThan(1024 * 1024);
      }),
    ),
  );

  it.live("rejects wrong size, digest, expansion size, and expansion digest", () =>
    live(
      Effect.gen(function* () {
        const { fs, staging, add, prepare, sha } = yield* setup();
        const bytes = encoder.encode("addon");
        const checksum = yield* sha(bytes);
        const compressed = yield* add("addon", "engine.node.gz", NodeZlib.gzipSync(bytes), {
          kind: "data",
          gzip: { size: bytes.length, sha256: checksum },
        });
        const badHash = "f".repeat(64);
        for (const resource of [
          { ...compressed, size: compressed.size + 1 },
          { ...compressed, sha256: badHash },
          { ...compressed, gzip: { size: bytes.length - 1, sha256: checksum } },
          { ...compressed, gzip: { size: bytes.length, sha256: badHash } },
        ]) {
          expect((yield* prepare([resource]).pipe(Effect.flip)).code).toBe("integrity");
          expect(yield* fs.readDirectory(staging)).toEqual([]);
        }
      }),
    ),
  );

  it.live("stops expanding an archive at its declared size", () =>
    live(
      Effect.gen(function* () {
        const { sha } = yield* setup();
        const bytes = new Uint8Array(8 * 1024 * 1024);
        const archive = NodeZlib.gzipSync(bytes);
        const sha256 = yield* sha(bytes);
        const exact = yield* expandFeatureWorkerResource(archive, { size: bytes.length, sha256 });
        expect(exact.byteLength).toBe(bytes.length);
        for (const size of [1, 64 * 1024, bytes.length - 1]) {
          const error = yield* expandFeatureWorkerResource(archive, { size, sha256 }).pipe(
            Effect.flip,
          );
          // zlib raises this itself, so the rest of the archive is never expanded.
          expect(error.cause).toMatchObject({ code: "ERR_BUFFER_TOO_LARGE" });
        }
      }),
    ),
  );

  it.live("rejects symlink substitutions even when the target has the declared bytes", () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, releases, add, prepare } = yield* setup();
        const resource = yield* add("echo", "echo.mjs", echo);
        const original = path.join(releases, resource.path);
        const outside = path.join(root, "outside.mjs");
        yield* fs.rename(original, outside);
        yield* fs.symlink(outside, original);
        expect((yield* prepare([resource]).pipe(Effect.flip)).code).toBe("integrity");
        yield* fs.remove(original);
        const sibling = path.join(releases, "sibling.mjs");
        yield* fs.rename(outside, sibling);
        yield* fs.symlink(sibling, original);
        expect((yield* prepare([resource]).pipe(Effect.flip)).code).toBe("integrity");
      }),
    ),
  );

  it.live.each([
    ["not executable", 0o644],
    ["setuid", 0o4755],
  ] as const)("refuses a native worker that is %s", ([, mode]) =>
    live(
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const { fs, path, releases, add, prepare } = yield* setup();
        const resource = yield* add("engine", "engine", printsOwnPath, { kind: "native-worker" });
        const source = path.join(releases, resource.path);
        yield* fs.chmod(source, 0o755);
        yield* prepare([resource]);
        yield* fs.chmod(source, mode);
        expect((yield* fs.stat(source)).mode & 0o7777).toBe(mode);
        expect((yield* prepare([resource]).pipe(Effect.flip)).code).toBe("integrity");
      }),
    ),
  );

  it.live("runs a native worker from its verified private copy", () =>
    live(
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const { fs, path, staging, releases, worker, add, prepare } = yield* setup();
        const resource = yield* add("engine", "engine", printsOwnPath, { kind: "native-worker" });
        const source = path.join(releases, resource.path);
        yield* fs.chmod(source, 0o755);
        const prepared = yield* prepare([resource]);
        yield* fs.writeFileString(source, `#!/bin/sh\necho '"replaced"'\n`);
        const output = yield* prepared
          .bind(worker, () => true, yield* Effect.scope)
          .open("engine", null)
          .pipe(Stream.runCollect);
        expect(output).toEqual([expect.stringContaining(staging + path.sep)]);
        const [executable] = output;
        expect((yield* fs.stat(String(executable))).mode & 0o7777).toBe(0o500);
      }),
    ),
  );

  it.live("selects a platform and architecture variant for every resource ID", () =>
    live(
      Effect.gen(function* () {
        const { fs, worker, add, prepare } = yield* setup();
        const arm = yield* add("model", "arm.bin", "arm", {
          kind: "data",
          platforms: ["darwin"],
          architectures: ["arm64"],
        });
        const x64 = yield* add("model", "x64.bin", "x64", {
          kind: "data",
          platforms: ["darwin"],
          architectures: ["x64"],
        });
        const onDarwinArm = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(HostProcess.Architecture, "arm64"),
          );
        const prepared = yield* onDarwinArm(prepare([arm, x64]));
        const model = yield* prepared
          .bind(worker, () => true, yield* Effect.scope)
          .dataPath("model");
        expect(yield* fs.readFileString(model)).toBe("arm");
        for (const resource of [
          { ...x64, localId: "other" },
          { ...x64, architectures: arm.architectures },
        ]) {
          expect((yield* onDarwinArm(prepare([arm, resource])).pipe(Effect.flip)).code).toBe(
            "incompatible",
          );
        }
        const windows = yield* prepare([
          { ...x64, kind: "native-worker", platforms: ["win32"] },
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Architecture, "x64"),
          Effect.flip,
        );
        expect(windows.code).toBe("incompatible");
      }),
    ),
  );

  it.live("reclaims only stages marked with an exited PID", () =>
    live(
      Effect.gen(function* () {
        const { fs, path, staging, add, prepare } = yield* setup();
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const executable = yield* HostProcess.ExecutablePath;
        const pid = yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawner.spawn(ChildProcess.make(executable, ["-e", ""]));
            yield* child.exitCode;
            return child.pid;
          }),
        );
        const activeHost = yield* spawner.spawn(
          ChildProcess.make(executable, ["-e", "process.stdin.resume()"], { stdin: "pipe" }),
        );
        const dead = path.join(staging, "t3-project-worker-dead");
        const active = path.join(staging, "t3-project-worker-active");
        const unknown = path.join(staging, "t3-project-worker-unknown");
        yield* fs.makeDirectory(staging, { mode: 0o700 });
        for (const directory of [dead, active, unknown]) yield* fs.makeDirectory(directory);
        yield* fs.writeFileString(path.join(dead, ".t3-stage-owner.json"), JSON.stringify({ pid }));
        yield* fs.writeFileString(
          path.join(active, ".t3-stage-owner.json"),
          JSON.stringify({ pid: activeHost.pid }),
        );
        const resource = yield* add("echo", "echo.mjs", echo);
        if (!(yield* HostProcess.isWindows)) {
          // Other users could replace an executable staged under a shared root.
          yield* fs.chmod(staging, 0o777);
          expect((yield* prepare([resource]).pipe(Effect.flip)).code).toBe("unavailable");
          expect(yield* fs.exists(dead)).toBe(true);
          // Linux inherits setgid from a group-owned temporary directory.
          yield* fs.chmod(staging, 0o2700);
        }
        yield* prepare([resource]);
        expect(yield* fs.exists(dead)).toBe(false);
        expect(yield* fs.exists(active)).toBe(true);
        expect(yield* fs.exists(unknown)).toBe(true);
      }),
    ),
  );

  it.live("runs a staged one-shot worker with the launch envelope and scrubbed environment", () =>
    live(
      Effect.gen(function* () {
        const { fs, path, releases, worker, add, prepare } = yield* setup();
        const resource = yield* add("echo", "echo.mjs", echo);
        const prepared = yield* prepare([resource]);
        yield* fs.writeFileString(
          path.join(releases, resource.path),
          "throw new Error('replaced');",
        );
        const resources = prepared.bind(worker, () => true, yield* Effect.scope);
        const output = yield* resources.open("echo", { answer: 42 }).pipe(Stream.runCollect);
        const { repositories: _repositories, ...project } = worker.project;
        const systemRoot = (yield* HostProcess.Environment).SystemRoot;
        expect(output).toEqual([
          {
            format: 1,
            project,
            workerId: worker.workerId,
            generation: worker.generation,
            cache: worker.cache,
            input: { answer: 42 },
            cwd: yield* fs.realPath(project.workspaceRoot),
            env: {
              ELECTRON_RUN_AS_NODE: "1",
              ...((yield* HostProcess.isWindows) && systemRoot !== undefined
                ? { SystemRoot: systemRoot }
                : {}),
            },
          },
        ]);
        expect(
          (yield* resources.openQuery("echo", Stream.empty).pipe(Stream.runDrain, Effect.flip))
            .code,
        ).toBe("unavailable");
      }),
    ),
  );

  it.live.each(["query-v1", "query-v2", "query-v3"] as const)(
    "streams %s followups only",
    (protocol) =>
      live(
        Effect.gen(function* () {
          const { worker, add, prepare } = yield* setup();
          const resource = yield* add("query", "query.mjs", query, {
            protocol,
            maxInputBytes: 8192,
          });
          const prepared = yield* prepare([resource]);
          const resources = prepared.bind(worker, () => true, yield* Effect.scope);
          expect(resources.queryInputLimit("query")).toBe(resource.maxInputBytes);
          expect(resources.queryReadsFiles("query")).toBe(protocol !== "query-v1");
          expect(resources.queryReadsBytes("query")).toBe(protocol === "query-v3");
          expect(
            yield* resources
              .openQuery("query", Stream.make('"first"\n', '"second"\n'))
              .pipe(Stream.runCollect),
          ).toEqual([
            { input: "first", launchInput: null },
            { input: "second", launchInput: null },
          ]);
          expect(
            (yield* resources.open("query", null).pipe(Stream.runDrain, Effect.flip)).code,
          ).toBe("unavailable");
        }),
      ),
  );

  it.live("restages a worker once after its temporary directory is deleted", () =>
    live(
      Effect.gen(function* () {
        const { fs, path, staging, worker, add, prepare } = yield* setup();
        const resource = yield* add("query", "query.mjs", query, { protocol: "query-v1" });
        const data = yield* add("data", "data.bin", "data", { kind: "data" });
        const owner = yield* Effect.scope;
        const prepareScope = yield* Scope.fork(owner);
        const prepared = yield* prepare([resource, data]).pipe(Scope.provide(prepareScope));
        const bound = prepared.bind(worker, () => true, owner);
        const ask = bound.openQuery("query", Stream.make('"hi"\n')).pipe(Stream.runCollect);
        const answer = [{ input: "hi", launchInput: null }];
        yield* fs.remove(staging, { recursive: true });
        expect(yield* Effect.all([ask, ask], { concurrency: "unbounded" })).toEqual([
          answer,
          answer,
        ]);
        expect(yield* fs.readDirectory(staging)).toHaveLength(1);
        // Cleaners that go by age can delete a single file.
        const file = yield* bound.dataPath("data");
        yield* fs.remove(file);
        expect(yield* fs.readFileString(yield* bound.dataPath("data"))).toBe("data");
        expect(yield* ask).toEqual(answer);
        expect(path.dirname(yield* bound.dataPath("data"))).not.toBe(path.dirname(file));
        yield* Scope.close(prepareScope, Exit.void);
        expect(yield* fs.readDirectory(staging)).toEqual([]);
      }),
    ),
  );

  it.live("restages only current, admitted workers from unaltered installed files", () =>
    live(
      Effect.gen(function* () {
        const { fs, path, releases, staging, worker, add, prepare } = yield* setup();
        const resource = yield* add("echo", "echo.mjs", echo);
        const prepared = yield* prepare([resource]);
        const owner = yield* Effect.scope;
        yield* fs.remove(staging, { recursive: true });
        const codeOf = (bound: Resources.BoundWorkerResources) =>
          bound.open("echo", null).pipe(
            Stream.runDrain,
            Effect.flip,
            Effect.map((error) => error.code),
          );
        expect(yield* codeOf(prepared.bind(worker, () => false, owner))).toBe("stale");
        expect(yield* fs.exists(staging)).toBe(false);

        const source = path.join(releases, resource.path);
        const bound = prepared.bind(worker, () => true, owner);
        yield* fs.writeFileString(source, echo.replace("text", "test"));
        expect(yield* codeOf(bound)).toBe("integrity");
        expect(yield* fs.readDirectory(staging)).toEqual([]);

        yield* fs.writeFileString(source, echo);
        // Consent can be revoked while the files are written again.
        const revoked = prepared.bind(
          worker,
          () => true,
          owner,
          Effect.fail(new FeatureResourceError({ code: "unavailable" })),
        );
        expect(yield* codeOf(revoked)).toBe("unavailable");
        expect(yield* bound.open("echo", null).pipe(Stream.runCollect)).toHaveLength(1);
      }),
    ),
  );

  it.live("rejects truncated, oversized, and malformed UTF-8 frames", () =>
    live(
      Effect.gen(function* () {
        const { worker, add, prepare } = yield* setup();
        const cases = [
          { script: 'process.stdout.write("null");', code: "invalid-output" },
          { script: 'console.log("false");', code: "output-limit" },
          {
            script: "process.stdout.write(Buffer.from([34, 255, 34, 10]));",
            code: "invalid-output",
          },
        ];
        for (const { script, code } of cases) {
          const resource = yield* add(
            "test",
            "test.mjs",
            "for await (const _chunk of process.stdin) {} " + script,
            { maxFrameBytes: 4 },
          );
          const prepared = yield* prepare([resource]);
          const bound = prepared.bind(worker, () => true, yield* Effect.scope);
          expect((yield* bound.open("test", null).pipe(Stream.runDrain, Effect.flip)).code).toBe(
            code,
          );
        }
      }),
    ),
  );

  it.live.each(["consumer interrupt", "owner close"] as const)(
    "terminates the real child on %s",
    (mode) =>
      live(
        Effect.gen(function* () {
          const { worker, add, prepare } = yield* setup();
          const resource = yield* add("watch", "watch.mjs", hangs);
          const owner = yield* Scope.fork(yield* Effect.scope);
          const prepared = yield* prepare([resource]);
          const resources = prepared.bind(worker, () => true, owner);
          const started = yield* Deferred.make<number>();
          const fiber = yield* resources.open("watch", null).pipe(
            Stream.runForEach((value) => Deferred.succeed(started, pidFromFrame(value))),
            Effect.forkScoped,
          );
          const pid = yield* Deferred.await(started);
          expect(() => signalExistence(pid)).not.toThrow();
          if (mode === "consumer interrupt") yield* Fiber.interrupt(fiber);
          else yield* Scope.close(owner, Exit.void);
          expect(() => signalExistence(pid)).toThrow(expect.objectContaining({ code: "ESRCH" }));
          yield* Fiber.await(fiber);
        }),
      ),
  );

  it.live("refuses stale opens and data access, including frames from an existing process", () =>
    live(
      Effect.gen(function* () {
        const { worker, add, prepare } = yield* setup();
        const data = yield* add("data", "data.bin", "data", { kind: "data" });
        const resource = yield* add("query", "query.mjs", query, { protocol: "query-v1" });
        const prepared = yield* prepare([data, resource]);
        let current = true;
        const bound = prepared.bind(worker, () => current, yield* Effect.scope);
        const first = yield* Deferred.make<void>();
        const assertStale = bound
          .openQuery(
            "query",
            Stream.concat(
              Stream.make('"first"\n'),
              Stream.fromEffect(Deferred.await(first).pipe(Effect.as('"second"\n'))),
            ),
          )
          .pipe(
            Stream.runForEach(() =>
              Effect.sync(() => {
                current = false;
              }).pipe(Effect.andThen(Deferred.succeed(first, undefined))),
            ),
            Effect.flip,
          );
        expect((yield* assertStale).code).toBe("stale");
        expect(bound.queryInputLimit("query")).toBeUndefined();
        expect(
          (yield* bound.openQuery("query", Stream.empty).pipe(Stream.runDrain, Effect.flip)).code,
        ).toBe("stale");
        expect((yield* bound.dataPath("data").pipe(Effect.flip)).code).toBe("stale");
      }),
    ),
  );
});
