import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  featureResourceDirectory,
  type FeatureResourceDeclaration,
} from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as FeatureResources from "./FeatureResources.ts";

const prepare = Effect.fn("FeatureResources.test.prepare")(function* (
  source: string,
  overrides: Partial<FeatureResourceDeclaration> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "feature-resources-test-" });
  const identity = { pluginId: "test/helper", releaseId: "v1", hostApiVersion: "1" };
  const directory = path.join(
    root,
    featureResourceDirectory(identity.pluginId, identity.releaseId),
  );
  yield* fs.makeDirectory(directory, { recursive: true });
  const resourcePath = path.join(directory, "helper.mjs");
  yield* fs.writeFileString(resourcePath, source);
  const sha256 = Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(source)));
  const declaration: FeatureResourceDeclaration = {
    localId: "helper",
    kind: "node-script",
    path: "helper.mjs",
    sha256,
    platforms: ["linux", "darwin", "win32"],
    architectures: ["x64", "arm64"],
    maxInputBytes: 4_096,
    maxOutputBytes: 4_096,
    timeoutMs: 5_000,
    ...overrides,
  };
  return { root, directory, resourcePath, release: { ...identity, resources: [declaration] } };
});

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest);
const echo =
  'let text=""; for await(const chunk of process.stdin) text+=chunk; process.stdout.write(text);';
const output = (body: string) => `for await(const chunk of process.stdin) {} ${body}`;

describe("scoped feature helper resources", () => {
  it.live(
    "executes only declared verified bytes with bounded input and an explicit child environment",
    () =>
      Effect.gen(function* () {
        const fixture = yield* prepare(
          `let text = "";
          for await (const chunk of process.stdin) text += chunk;
          process.stdout.write(JSON.stringify({
            input: JSON.parse(text),
            electronAsNode: process.env.ELECTRON_RUN_AS_NODE,
            hasPath: "PATH" in process.env,
            hasNodeOptions: "NODE_OPTIONS" in process.env
          }));`,
        );
        const context = yield* Layer.build(
          FeatureResources.layerFromRoot(fixture.root).pipe(Layer.provide(ProcessRunner.layer)),
        );
        const host = Context.get(context, FeatureResources.FeatureResources);
        let admitted = false;
        const bound = yield* host.bind(fixture.release, () => admitted);
        expect((yield* bound.run("helper", null).pipe(Effect.flip)).code).toBe("stale");
        admitted = true;
        expect(yield* bound.run("helper", { files: ["src/index.ts"] })).toEqual({
          input: { files: ["src/index.ts"] },
          electronAsNode: "1",
          hasPath: false,
          hasNodeOptions: false,
        });
        expect((yield* bound.run("undeclared", null).pipe(Effect.flip)).code).toBe("unavailable");
        expect((yield* bound.run("helper", "x".repeat(4_096)).pipe(Effect.flip)).code).toBe(
          "invalid-input",
        );
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(fixture.resourcePath, echo);
        expect((yield* bound.run("helper", null).pipe(Effect.flip)).code).toBe("integrity");
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect(
    "rejects missing, incompatible, escaped, or changed resources before starting work",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* prepare(echo);
        const context = yield* Layer.build(
          FeatureResources.layerFromRoot(fixture.root).pipe(Layer.provide(ProcessRunner.layer)),
        );
        const host = Context.get(context, FeatureResources.FeatureResources);
        const declaration = fixture.release.resources[0]!;
        for (const patch of [
          { path: "../helper.mjs" },
          { path: "/helper.mjs" },
          { path: "nested//helper.mjs" },
        ]) {
          expect(
            (yield* host
              .bind({ ...fixture.release, resources: [{ ...declaration, ...patch }] }, () => true)
              .pipe(Effect.flip)).code,
          ).toBe("incompatible");
        }
        expect(
          (yield* host
            .bind({ ...fixture.release, releaseId: "missing" }, () => true)
            .pipe(Effect.flip)).code,
        ).toBe("unavailable");
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "feature-resource-outside-" });
        const external = path.join(outside, "helper.mjs");
        yield* fs.writeFileString(external, echo);
        yield* fs.remove(fixture.resourcePath);
        yield* fs.symlink(external, fixture.resourcePath);
        expect((yield* host.bind(fixture.release, () => true).pipe(Effect.flip)).code).toBe(
          "integrity",
        );
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("rejects a resource targeting another host platform", () =>
    Effect.gen(function* () {
      const fixture = yield* prepare(echo, { platforms: ["win32"] });
      const context = yield* Layer.build(
        FeatureResources.layerFromRoot(fixture.root).pipe(Layer.provide(ProcessRunner.layer)),
      );
      const host = Context.get(context, FeatureResources.FeatureResources);
      expect((yield* host.bind(fixture.release, () => true).pipe(Effect.flip)).code).toBe(
        "incompatible",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(services),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("admits a verified helper on a standalone host without system Node", () =>
    Effect.gen(function* () {
      const fixture = yield* prepare(echo);
      const context = yield* Layer.build(
        FeatureResources.layerFromRoot(fixture.root).pipe(Layer.provide(ProcessRunner.layer)),
      );
      const host = Context.get(context, FeatureResources.FeatureResources);
      const bound = yield* host.bind(fixture.release, () => true);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(fixture.resourcePath, "throw new Error('changed');");
      expect((yield* bound.run("helper", null).pipe(Effect.flip)).code).toBe("integrity");
    }).pipe(
      Effect.scoped,
      Effect.provide(services),
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.Environment, { PATH: "/missing-t3-helper-node" }),
    ),
  );

  it.live.each([
    [output('process.stdout.write("x".repeat(2048));'), "output-limit"],
    [output('process.stderr.write("private diagnostic"); process.exitCode=3;'), "process"],
    [output('process.stdout.write("not-json");'), "invalid-output"],
  ] as const)("bounds helper failures without exposing raw diagnostics: %s", ([source, code]) =>
    Effect.gen(function* () {
      const fixture = yield* prepare(source, { maxOutputBytes: 1_024 });
      const context = yield* Layer.build(
        FeatureResources.layerFromRoot(fixture.root).pipe(Layer.provide(ProcessRunner.layer)),
      );
      const bound = yield* Context.get(context, FeatureResources.FeatureResources).bind(
        fixture.release,
        () => true,
      );
      const error = yield* bound.run("helper", null).pipe(Effect.flip);
      expect(error.code).toBe(code);
      expect(JSON.stringify(error)).not.toContain("private diagnostic");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("interrupts owned work and fences a response after its activation becomes stale", () =>
    Effect.gen(function* () {
      const fixture = yield* prepare(echo);
      const entered = yield* Deferred.make<void>();
      const complete = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const lateEntered = yield* Deferred.make<void>();
      let calls = 0;
      const runner = ProcessRunner.ProcessRunner.of({
        run: () =>
          Effect.acquireUseRelease(
            Effect.suspend(() =>
              Deferred.succeed(++calls === 1 ? entered : lateEntered, undefined),
            ),
            () =>
              Deferred.await(complete).pipe(
                Effect.as({
                  stdout: '{"completed":true}',
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
              ),
            () => Deferred.succeed(released, undefined),
          ),
      });
      const context = yield* Layer.build(
        FeatureResources.layerFromRoot(fixture.root).pipe(
          Layer.provide(Layer.succeed(ProcessRunner.ProcessRunner, runner)),
        ),
      );
      let current = true;
      const bound = yield* Context.get(context, FeatureResources.FeatureResources).bind(
        fixture.release,
        () => current,
      );
      const fiber = yield* bound.run("helper", null).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(fiber);
      yield* Deferred.await(released);
      const late = yield* bound.run("helper", null).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(lateEntered);
      current = false;
      yield* Deferred.succeed(complete, undefined);
      expect((yield* Fiber.join(late)).code).toBe("stale");
      expect((yield* bound.run("helper", null).pipe(Effect.flip)).code).toBe("stale");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
