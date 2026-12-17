// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fixture needs a child PID and exit event independent of the worker supervisor.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  type FeatureProjectWorker,
  FeatureProjectWorkerDeclaration,
  type FeatureProjectWorkerResource,
} from "@t3tools/plugin-api/feature-project-workers";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as Resources from "./FeatureWorkerResources.ts";
import * as Staging from "./FeatureWorkerStaging.ts";

const identity = { pluginId: "test/worker-resources", releaseId: "one", hostApiVersion: "1" };
const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest);
const encode = (text: string) => new TextEncoder().encode(text);
const decodeDeclaration = Schema.decodeUnknownEffect(FeatureProjectWorkerDeclaration);
const decodePid = Schema.decodeUnknownEffect(Schema.Int);
const decodeReady = Schema.decodeUnknownSync(
  Schema.Struct({
    pid: Schema.Int,
    cwd: Schema.String,
    input: Schema.String,
    hasPath: Schema.Boolean,
  }),
);
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const spawnSleep = Effect.acquireRelease(
  Effect.gen(function* () {
    const child = NodeChildProcess.spawn("sleep", ["600"], { stdio: "ignore" });
    const pid = child.pid;
    if (pid === undefined) return yield* Effect.die("spawn failed");
    const exited = yield* Deferred.make<void>();
    child.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));
    return {
      pid,
      kill: Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(exited))),
    };
  }),
  ({ kill }) => kill,
);
const prepare = Effect.fn("WorkerResources.test.prepare")(function* (
  files: ReadonlyArray<{
    id: string;
    kind: FeatureProjectWorkerResource["kind"];
    bytes: Uint8Array;
    mode?: number;
    protocol?: "query-v1";
  }>,
  onOutput?: (bytes: Uint8Array) => Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "worker-resource-test-" });
  const directory = path.join(
    root,
    featureResourceDirectory(identity.pluginId, identity.releaseId),
  );
  const workspace = path.join(root, "workspace");
  const cache = path.join(root, "cache");
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.makeDirectory(workspace);
  yield* fs.makeDirectory(cache);
  const resources: FeatureProjectWorkerResource[] = [];
  for (const file of files) {
    const pathname = `${file.id}${file.kind === "node-worker" ? ".mjs" : ".bin"}`;
    yield* fs.writeFile(path.join(directory, pathname), file.bytes, {
      mode: file.mode ?? (file.kind === "native-worker" ? 0o555 : 0o444),
    });
    resources.push({
      localId: file.id,
      kind: file.kind,
      ...(file.protocol && { protocol: file.protocol }),
      path: pathname,
      sha256: Hex.encode(yield* digest.digest(Digest.sha256, file.bytes)),
      size: file.bytes.length,
      platforms: ["linux", "darwin", "win32"],
      architectures: ["x64", "arm64"],
      maxInputBytes: 4096,
      maxFrameBytes: 4096,
    });
  }
  const declaration = yield* decodeDeclaration({ localId: "index", version: 1, resources });
  const context: FeatureProjectWorker["Service"] = {
    project: {
      environmentId: EnvironmentId.make("worker-resources"),
      projectId: ProjectId.make("resources-project"),
      title: "Resources",
      workspaceRoot: workspace,
      archived: false,
      repositories: [{ id: "repo", name: "Repository", root: workspace }],
    },
    workerId: "worker",
    generation: "one",
    cache: { directory: cache, revision: "root-one", retention: "derived" },
    worktrees: () => Effect.succeed({ items: [], complete: true }),
  };
  const streams = yield* Effect.service(ProcessRunner.ProcessStreams).pipe(
    Effect.provide(ProcessRunner.streamLayer),
  );
  const built = yield* Layer.build(
    Resources.layerFromRoot(root).pipe(
      Layer.provide(
        Layer.succeed(ProcessRunner.ProcessStreams, {
          open: (input, owner) => {
            const output = streams.open(input, owner);
            return onOutput ? Stream.tap(output, onOutput) : output;
          },
        }),
      ),
    ),
  );
  const host = Context.get(built, Resources.FeatureWorkerResources);
  return { root, directory, declaration, context, host };
});

describe("verified project worker resources", () => {
  it.live(
    "streams verified bytes in the project cwd and closes a SIGTERM-ignoring child when its stream ends",
    () =>
      Effect.gen(function* () {
        const fixture = yield* prepare([
          {
            id: "watch",
            kind: "node-worker",
            bytes: encode(`
      let text='';for await(const chunk of process.stdin)text+=chunk;
      const request=JSON.parse(text);process.on('SIGTERM',()=>{});
      process.stdout.write(JSON.stringify({pid:process.pid,cwd:process.cwd(),input:request.input,hasPath:'PATH' in process.env})+'\\n');
      setInterval(()=>{},1000);
    `),
          },
          { id: "model", kind: "data", bytes: encode("verified model") },
        ]);
        const prepared = yield* fixture.host.prepare(identity, fixture.declaration);
        let current = true;
        const resources = prepared.bind(fixture.context, () => current, yield* Effect.scope);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const model = yield* resources.dataPath("model");
        expect(yield* fs.readFileString(model)).toBe("verified model");
        yield* fs.chmod(path.join(fixture.directory, "watch.mjs"), 0o600);
        yield* fs.writeFileString(
          path.join(fixture.directory, "watch.mjs"),
          "throw new Error('replaced source');",
        );
        const output = yield* resources
          .open("watch", "index")
          .pipe(Stream.take(1), Stream.runCollect);
        const ready = decodeReady(output[0]);
        expect(yield* fs.realPath(ready.cwd)).toBe(
          yield* fs.realPath(fixture.context.project.workspaceRoot),
        );
        expect(ready).toMatchObject({
          input: "index",
          hasPath: false,
        });
        expect(() => process.kill(ready.pid, 0)).toThrow();
        current = false;
        expect((yield* resources.dataPath("model").pipe(Effect.flip)).code).toBe("stale");
        expect((yield* resources.open("watch", null).pipe(Stream.runDrain, Effect.flip)).code).toBe(
          "stale",
        );
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "isolates correlated reads in one verified child until protocol failure or worker shutdown",
    () =>
      Effect.gen(function* () {
        const hanging = yield* Deferred.make<void>();
        const fixture = yield* prepare(
          ["index", "lookup"].map((id) => ({
            id,
            kind: "node-worker" as const,
            protocol: "query-v1" as const,
            bytes: encode(`
          import {createInterface} from 'node:readline';
          const lines = createInterface({input:process.stdin});
          let envelope;
          for await (const line of lines) {
            if (!envelope) { envelope = JSON.parse(line); continue; }
            const {id, worktreePath, input} = JSON.parse(line);
            if (input === "hang") { process.stdout.write("{"); continue; }
            if (input === "wrong") process.stdout.write(JSON.stringify({id:id+1,value:null})+"\\n");
            else process.stdout.write(JSON.stringify({id,value:{pid:process.pid,input,worktreePath,project:envelope.project.projectId,projectKeys:Object.keys(envelope.project).sort(),resource:${JSON.stringify(id)}}})+"\\n");
          }
        `),
          })),
          (chunk) =>
            chunk.length === 1 && chunk[0] === 123
              ? Deferred.succeed(hanging, undefined).pipe(Effect.asVoid)
              : Effect.void,
        );
        const owner = yield* Scope.fork(yield* Effect.scope);
        const resources = (yield* fixture.host.prepare(identity, fixture.declaration)).bind(
          fixture.context,
          () => true,
          owner,
        );
        const parse = Schema.decodeUnknownEffect(
          Schema.Struct({
            pid: Schema.Int,
            input: Schema.String,
            worktreePath: Schema.NullOr(Schema.String),
            project: ProjectId,
            projectKeys: Schema.Array(Schema.String),
            resource: Schema.String,
          }),
        );
        const read = (input: string, resourceId = "index") =>
          resources.query(resourceId, "/current", input).pipe(Effect.flatMap(parse));
        const first = yield* read("first");
        expect(first).toMatchObject({
          input: "first",
          project: fixture.context.project.projectId,
          projectKeys: ["archived", "environmentId", "projectId", "title", "workspaceRoot"],
          worktreePath: "/current",
          resource: "index",
        });
        expect(yield* read("second")).toEqual({ ...first, input: "second" });
        const lookup = yield* read("other resource", "lookup");
        expect(lookup).toMatchObject({
          input: "other resource",
          project: first.project,
          worktreePath: "/current",
          resource: "lookup",
        });
        expect(lookup.pid).not.toBe(first.pid);
        expect(() => process.kill(first.pid, 0)).toThrow();
        const returned = yield* read("back to index");
        expect(returned).toMatchObject({
          input: "back to index",
          project: first.project,
          worktreePath: "/current",
          resource: "index",
        });
        expect(returned.pid).not.toBe(lookup.pid);
        expect(() => process.kill(lookup.pid, 0)).toThrow();
        expect(
          (yield* resources.query("index", null, "x".repeat(4096)).pipe(Effect.flip)).code,
        ).toBe("invalid-input");
        expect((yield* resources.open("index", null).pipe(Stream.runDrain, Effect.flip)).code).toBe(
          "unavailable",
        );
        expect((yield* resources.query("index", null, "wrong").pipe(Effect.flip)).code).toBe(
          "invalid-output",
        );
        expect(() => process.kill(returned.pid, 0)).toThrow();
        const next = yield* read("restarted");
        const hung = yield* read("hang").pipe(Effect.forkScoped);
        yield* Deferred.await(hanging);
        yield* Fiber.interrupt(hung);
        expect(() => process.kill(next.pid, 0)).toThrow();
        const final = yield* read("after interruption");
        yield* Scope.close(owner, Exit.void);
        expect(() => process.kill(final.pid, 0)).toThrow();
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live.each([
    ["process.stdout.write('x'.repeat(4097));", "output-limit"],
    ["process.stdout.write('{');", "invalid-output"],
    ["process.stderr.write('private stderr');process.exitCode=7;", "process"],
  ] as const)("bounds stream failures without leaking worker diagnostics: %s", ([body, code]) =>
    Effect.gen(function* () {
      const fixture = yield* prepare([
        {
          id: "bad",
          kind: "node-worker",
          bytes: encode(`for await(const chunk of process.stdin){} ${body}`),
        },
      ]);
      const resources = (yield* fixture.host.prepare(identity, fixture.declaration)).bind(
        fixture.context,
        () => true,
        yield* Effect.scope,
      );
      const error = yield* resources.open("bad", null).pipe(Stream.runDrain, Effect.flip);
      expect(error.code).toBe(code);
      expect(JSON.stringify(error)).not.toContain("private stderr");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("closes an owned child even when its stream consumer outlives the worker", () =>
    Effect.gen(function* () {
      const fixture = yield* prepare([
        {
          id: "silent",
          kind: "node-worker",
          bytes: encode(
            `for await(const chunk of process.stdin){} process.stdout.write(JSON.stringify(process.pid)+'\\n');setInterval(()=>{},1000);`,
          ),
        },
      ]);
      const parent = yield* Effect.scope;
      const owner = yield* Scope.fork(parent);
      const resources = (yield* fixture.host.prepare(identity, fixture.declaration)).bind(
        fixture.context,
        () => true,
        owner,
      );
      const started = yield* Deferred.make<number>();
      yield* resources.open("silent", null).pipe(
        Stream.mapEffect((value) => decodePid(value)),
        Stream.runForEach((pid) =>
          Deferred.succeed(started, pid).pipe(Effect.andThen(Effect.never)),
        ),
        Effect.forkScoped,
      );
      const pid = yield* Deferred.await(started);
      yield* Scope.close(owner, Exit.void);
      expect(() => process.kill(pid, 0)).toThrow();
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "runs a declared compiled native worker and validates its executable mode and target",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        let executable = "/bin/cat";
        if (platform === "darwin") {
          // The copied platform binary needs an ad-hoc signature to run outside its system path.
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "worker-native-fixture-" });
          executable = path.join(directory, "cat");
          yield* fs.copyFile("/bin/cat", executable);
          yield* fs.chmod(executable, 0o755);
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const status = yield* spawner.exitCode(
            ChildProcess.make("/usr/bin/codesign", ["--force", "--sign", "-", executable]),
          );
          expect(status).toBe(0);
        }
        const fixture = yield* prepare([
          { id: "native", kind: "native-worker", bytes: yield* fs.readFile(executable) },
        ]);
        const resources = (yield* fixture.host.prepare(identity, fixture.declaration)).bind(
          fixture.context,
          () => true,
          yield* Effect.scope,
        );
        const values = yield* resources.open("native", { cursor: 7 }).pipe(Stream.runCollect);
        expect(values).toMatchObject([
          {
            format: 1,
            input: { cursor: 7 },
            cache: { revision: "root-one" },
            project: { projectId: fixture.context.project.projectId },
          },
        ]);
        yield* fs.chmod(path.join(fixture.directory, "native.bin"), 0o444);
        expect(
          (yield* fixture.host.prepare(identity, fixture.declaration).pipe(Effect.flip)).code,
        ).toBe("integrity");
        const architecture = yield* HostProcess.Architecture;
        const incompatible = yield* decodeDeclaration({
          ...fixture.declaration,
          resources: fixture.declaration.resources!.map((entry) => ({
            ...entry,
            architectures: [architecture === "x64" ? "arm64" : "x64"] as const,
          })),
        });
        expect((yield* fixture.host.prepare(identity, incompatible).pipe(Effect.flip)).code).toBe(
          "incompatible",
        );
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("refuses to stage worker data under a shared Unix root", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.chmod(root, 0o755);
      const staging = yield* Staging.makeWorkerStaging({ root });
      expect(Exit.isFailure(yield* Effect.exit(staging.stageDirectory))).toBe(true);
      expect(yield* fs.readDirectory(root)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "reclaims a killed owner's stage and leaves a live host, its own stages and unrelated directories untouched",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "worker-staging-test-" }),
          Staging.workerStagingRootName,
        );
        const dead = yield* spawnSleep;
        const live = yield* spawnSleep;
        const crashedScope = yield* Scope.fork(yield* Effect.scope);
        const liveScope = yield* Scope.fork(yield* Effect.scope);
        const deadStage = yield* (yield* Staging.makeWorkerStaging({
          root,
          ownerPid: dead.pid,
        })).stageDirectory.pipe(Effect.provideService(Scope.Scope, crashedScope));
        yield* fs.writeFileString(path.join(deadStage, "engine.bin"), "dead");
        const liveStage = yield* (yield* Staging.makeWorkerStaging({
          root,
          ownerPid: live.pid,
        })).stageDirectory.pipe(Effect.provideService(Scope.Scope, liveScope));
        yield* fs.writeFileString(path.join(liveStage, "engine.bin"), "live");
        const ownStage = yield* (yield* Staging.makeWorkerStaging({ root })).stageDirectory.pipe(
          Effect.provideService(Scope.Scope, crashedScope),
        );
        const unrelated = path.join(root, "unrelated");
        yield* fs.makeDirectory(unrelated);
        yield* fs.writeFileString(path.join(unrelated, "keep.txt"), "keep");
        const markerless = path.join(root, "t3-project-worker-markerless");
        yield* fs.makeDirectory(markerless);
        yield* fs.writeFileString(path.join(markerless, "keep.txt"), "keep");
        yield* dead.kill;
        const reopenedStage = yield* (yield* Staging.makeWorkerStaging({ root })).stageDirectory;
        expect(yield* fs.exists(deadStage)).toBe(false);
        expect(yield* fs.readFileString(path.join(liveStage, "engine.bin"))).toBe("live");
        expect(yield* fs.exists(ownStage)).toBe(true);
        expect(yield* fs.readFileString(path.join(unrelated, "keep.txt"))).toBe("keep");
        expect(yield* fs.readFileString(path.join(markerless, "keep.txt"))).toBe("keep");
        expect(yield* fs.exists(reopenedStage)).toBe(true);
        expect(isAlive(live.pid)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("stages prepared resources under the owned root and reclaims a dead owner's stage", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "worker-staging-prepare-" });
      const root = path.join(base, Staging.workerStagingRootName);
      yield* Effect.gen(function* () {
        const files = yield* FileSystem.FileSystem;
        const dead = yield* spawnSleep;
        const crashedScope = yield* Scope.fork(yield* Effect.scope);
        const deadStage = yield* (yield* Staging.makeWorkerStaging({
          root,
          ownerPid: dead.pid,
        })).stageDirectory.pipe(Effect.provideService(Scope.Scope, crashedScope));
        yield* files.writeFileString(path.join(deadStage, "engine.bin"), "dead");
        yield* dead.kill;
        const fixture = yield* prepare([
          { id: "model", kind: "data", bytes: encode("verified model") },
        ]);
        const staged = yield* Effect.scoped(
          Effect.gen(function* () {
            const prepared = yield* fixture.host.prepare(identity, fixture.declaration);
            const resources = prepared.bind(fixture.context, () => true, yield* Effect.scope);
            const model = yield* resources.dataPath("model");
            expect(model.startsWith(root + path.sep)).toBe(true);
            expect(yield* files.readFileString(model)).toBe("verified model");
            expect(yield* files.exists(deadStage)).toBe(false);
            return path.dirname(model);
          }),
        );
        expect(yield* files.exists(staged)).toBe(false);
      }).pipe(Effect.provideService(HostProcess.TemporaryDirectory, base));
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
