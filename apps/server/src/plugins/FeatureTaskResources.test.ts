import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  featureResourceDirectory,
  type FeatureResourceDeclaration,
} from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";

import * as FeatureTaskResources from "./FeatureTaskResources.ts";

const services = FeatureTaskResources.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
);
const release = { pluginId: "test/tasks", releaseId: "one", hostApiVersion: "1" };
const prepare = Effect.fn("test.prepareTaskResource")(function* (body: string, timeoutMs = 5_000) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const host = yield* FeatureTaskResources.FeatureTaskResources;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const directory = path.join(root, featureResourceDirectory(release.pluginId, release.releaseId));
  yield* fs.makeDirectory(directory, { recursive: true });
  const file = path.join(directory, "helper.mjs");
  const bytes = new TextEncoder().encode(
    'let input = ""; for await (const chunk of process.stdin) input += chunk; ' + body,
  );
  yield* fs.writeFile(file, bytes);
  const declaration: FeatureResourceDeclaration = {
    localId: "helper",
    kind: "node-script",
    path: "helper.mjs",
    sha256: yield* digest.digestHex(Digest.sha256, bytes),
    platforms: ["linux", "darwin", "win32"],
    architectures: ["x64", "arm64"],
    maxInputBytes: 256,
    maxOutputBytes: 1024,
    timeoutMs,
  };
  const bind = (overrides: Partial<FeatureResourceDeclaration> = {}) =>
    host.bind(release, [{ ...declaration, ...overrides }], root);
  return { bind, file, root, bytes };
});

it.live("checks the claim at launch, runs a private copy and discards the parent environment", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* prepare(`console.log(JSON.stringify({
      input: JSON.parse(input), node: process.env.ELECTRON_RUN_AS_NODE,
      path: process.env.PATH, options: process.env.NODE_OPTIONS, directory: process.cwd()
    }))`);
    const bound = yield* fixture.bind();
    const active = Effect.succeed(true);
    expect(yield* bound.run("absent", null, active).pipe(Effect.flip)).toMatchObject({
      code: "unavailable",
    });
    expect(yield* bound.run("helper", "é".repeat(150), active).pipe(Effect.flip)).toMatchObject({
      code: "invalid-input",
    });
    expect(yield* bound.run("helper", null, Effect.succeed(false)).pipe(Effect.flip)).toMatchObject(
      { code: "stale" },
    );
    const result = yield* bound.run(
      "helper",
      42,
      fs.remove(fixture.file).pipe(Effect.as(true), Effect.orDie),
    );
    expect(result).toEqual({ input: 42, node: "1", directory: expect.any(String) });
    if (
      result &&
      typeof result === "object" &&
      "directory" in result &&
      typeof result.directory === "string"
    )
      expect(yield* fs.exists(result.directory)).toBe(false);
    yield* fs.writeFileString(fixture.file, "throw Error()");
    expect(yield* bound.run("helper", null, active).pipe(Effect.flip)).toMatchObject({
      code: "integrity",
    });
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("rejects the wrong platform, digest and linked files before activation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { bind, file, root, bytes } = yield* prepare("console.log(input)");
    expect(yield* bind({ platforms: ["win32"] }).pipe(Effect.flip)).toMatchObject({
      code: "incompatible",
    });
    expect(yield* bind({ sha256: "0".repeat(64) }).pipe(Effect.flip)).toMatchObject({
      code: "integrity",
    });
    const outside = path.join(root, "outside.mjs");
    yield* fs.writeFile(outside, bytes);
    expect(
      yield* bind({ path: path.relative(path.dirname(file), outside) }).pipe(Effect.flip),
    ).toMatchObject({ code: "integrity" });
    const oversized = new Uint8Array(65_537);
    yield* fs.writeFile(file, oversized);
    const digest = yield* Digest.Digest;
    expect(
      yield* bind({ sha256: yield* digest.digestHex(Digest.sha256, oversized) }).pipe(Effect.flip),
    ).toMatchObject({ code: "integrity" });
    yield* fs.remove(file);
    yield* fs.symlink(outside, file);
    expect(yield* bind().pipe(Effect.flip)).toMatchObject({ code: "integrity" });
  }).pipe(
    Effect.scoped,
    Effect.provide(services),
    Effect.provideService(HostProcess.Platform, "linux"),
  ),
);

it.live.each([
  ['console.log("x".repeat(2048))', "output-limit"],
  ['console.error("x".repeat(2048))', "output-limit"],
  ['console.error("private diagnostic"); process.exitCode=3', "process"],
  ['console.log("not JSON")', "invalid-output"],
  ["setInterval(() => {}, 1000)", "deadline"],
] as const)("reports a bounded helper error for %s", ([body, code]) =>
  Effect.gen(function* () {
    const { bind } = yield* prepare(body, code === "deadline" ? 100 : 5_000);
    const bound = yield* bind();
    const error = yield* bound.run("helper", null, Effect.succeed(true)).pipe(Effect.flip);
    expect(error.code).toBe(code);
    expect(JSON.stringify(error)).not.toContain("private diagnostic");
  }).pipe(Effect.scoped, Effect.provide(services)),
);
