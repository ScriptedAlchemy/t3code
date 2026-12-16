// @effect-diagnostics nodeBuiltinImport:off -- The fixture serves partial HTTP responses and computes SHA-256 pins independently of the installer.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { readArtifactSelection } from "@t3tools/plugin-api/artifact-selection";
import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { packPluginDistribution } from "./pack-plugin-distribution.ts";
import { ArtifactFiles } from "../apps/server/src/plugins/artifactFiles.ts";
import { installPluginDistribution } from "../apps/server/src/plugins/distribution.ts";

const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const manifestPath = "/version/federation-artifacts.json";
const identity = { pluginId: "example/query", releaseId: "v1" };
const target = { platforms: ["linux"], architectures: ["x64"] } as const;
const entry = JSON.stringify({
  metaData: { publicPath: "auto", remoteEntry: { path: "", name: "remote.js" } },
});
const worker = 'throw new Error("Workers must never run in the installer");';
const files = {
  "node/mf-manifest.json": entry,
  "node/remote.js": "throw new Error('Node remote evaluated');",
  "web/mf-manifest.json": entry,
  "web/remote.js": "throw new Error('Web remote evaluated');",
  "resources/worker.mjs": worker,
  "resources/engine.node.gz": "compressed data",
};
const inventory = {
  format: 1,
  ...identity,
  ...target,
  targets: { node: "node/mf-manifest.json", web: "web/mf-manifest.json", resources: "resources" },
  files: Object.entries(files).map(([path, content]) => ({
    path,
    size: content.length,
    sha256: sha(content),
    mode: 0o444,
  })),
};
const inventorySha256 = sha(canonicalArtifactJson(inventory));
const base = `/version/plugin-artifacts/installed/${inventorySha256}/`;
const addon = base + "files/resources/engine.node.gz";
const limits = { ...target, maxInputBytes: 1024, maxFrameBytes: 1024 };
const feature = {
  format: 27,
  ...identity,
  hostApiVersion: "1",
  effectVersion: "4.2.0",
  reactVersion: "19.3.0",
  operations: [{ localId: "query", version: "1", scope: "project", access: "read" }],
  contributions: [],
  artifacts: {
    node: { entry: "https://unavailable.example.test/node/mf-manifest.json", expose: "./feature" },
    web: { entry: `/federation/installed/${inventorySha256}/web/mf-manifest.json`, expose: "./ui" },
  },
} satisfies FeaturePluginRelease;
const release = {
  ...feature,
  projectWorkers: [
    {
      localId: "project",
      version: 1,
      resources: [
        {
          ...limits,
          localId: "engine",
          kind: "node-worker",
          protocol: "query-v1",
          path: "worker.mjs",
          sha256: sha(worker),
          size: worker.length,
        },
        {
          ...limits,
          localId: "addon",
          kind: "data",
          path: "engine.node.gz",
          sha256: sha(files["resources/engine.node.gz"]),
          size: files["resources/engine.node.gz"].length,
        },
      ],
    },
  ],
} satisfies FeaturePluginRelease;
const variant = {
  platform: "linux",
  architecture: "x64",
  libc: "glibc",
  minNapi: 8,
  release,
  inventorySha256,
};
const manifest = { format: 1, ...identity, variants: [variant] };
const manifestBody = (input: unknown) => JSON.stringify(input, null, 2) + "\n";

async function fixture() {
  const requests: string[] = [];
  const bodies = new Map([
    [manifestPath, manifestBody(manifest)],
    [base + "inventory.json", JSON.stringify(inventory)],
    ...Object.entries(files).map(([name, body]) => [base + "files/" + name, body] as const),
  ]);
  const handlers = new Map<string, (res: NodeHttp.ServerResponse) => void>();
  const server = NodeHttp.createServer((request, response) => {
    const path = request.url!;
    requests.push(path);
    const handler = handlers.get(path);
    if (handler) return handler(response);
    const body = bodies.get(path);
    if (body === undefined) response.writeHead(404);
    response.end(body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address.");
  const url = `http://127.0.0.1:${address.port}${manifestPath}`;
  const close = async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  };
  return { requests, bodies, handlers, url, close, [Symbol.asyncDispose]: close };
}

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-distribution-" });
  const output = path.join(parent, "package");
  const source = yield* Effect.acquireDisposable(Effect.promise(fixture));
  const install = ({
    platform = "linux",
    ...input
  }: {
    manifest?: string;
    sha256?: string;
    platform?: NodeJS.Platform;
  } = {}) =>
    installPluginDistribution({
      output,
      manifest: source.url,
      sha256: sha(source.bodies.get(manifestPath)!),
      ...input,
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.LinuxLibc, "gnu"),
    );
  return { ...source, fs, path, parent, output, install };
});
const provide = Effect.provide([NodeServices.layer, NodeCryptoLayer.layer, FetchHttpClient.layer]);

describe("pinned feature distribution", () => {
  it.live("installs one portable feature on Windows, macOS and Linux and reopens offline", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const platform = "win32";
      const node = { ...feature, artifacts: { node: feature.artifacts.node } };
      const descriptor = f.path.join(f.parent, "release.json");
      const directory = f.path.join(f.parent, "dist");
      const output = f.path.join(f.parent, "upload");
      yield* f.fs.writeFileString(descriptor, manifestBody(node));
      yield* f.fs.makeDirectory(f.path.join(directory, "node"), { recursive: true });
      for (const [file, bytes] of Object.entries(files)) {
        if (file.startsWith("node/"))
          yield* f.fs.writeFileString(f.path.join(directory, file), bytes);
      }
      const packed = yield* packPluginDistribution({
        release: descriptor,
        files: directory,
        output,
        platform: "portable",
        arch: undefined,
        libc: undefined,
        minNapi: 8,
      });
      const digest = packed.inventorySha256;
      f.bodies.clear();
      for (const file of yield* f.fs.readDirectory(output, { recursive: true })) {
        const fullPath = f.path.join(output, file);
        if ((yield* f.fs.stat(fullPath)).type === "File")
          f.bodies.set(
            "/version/" + file.split(f.path.sep).join("/"),
            yield* f.fs.readFileString(fullPath),
          );
      }
      expect(sha(f.bodies.get(manifestPath)!)).toBe(packed.sha256);
      const first = yield* f.install({ platform });
      expect(first.release).toEqual(node);
      expect(f.requests.toSorted()).toEqual([...f.bodies.keys()].toSorted());
      for (const os of ["linux", "darwin"] as const) {
        const next = yield* installPluginDistribution({
          manifest: f.url,
          sha256: packed.sha256,
          output: f.path.join(f.parent, os),
        }).pipe(
          Effect.provideService(HostProcess.Platform, os),
          Effect.provideService(HostProcess.Architecture, "arm64"),
          Effect.provideService(HostProcess.LinuxLibc, "musl"),
        );
        expect(next).toEqual(first);
      }
      yield* Effect.promise(f.close);
      expect(yield* f.install({ platform })).toEqual(first);
      expect(yield* f.fs.exists(f.path.join(f.output, "public"))).toBe(false);
      const store = f.path.join(f.output, "plugin-artifacts");
      const artifacts = yield* Effect.acquireRelease(
        Effect.sync(() => new ArtifactFiles(store, first.lock, platform, "x64")),
        (files) => Effect.promise(() => files.close()),
      );
      const url = yield* Effect.promise(() => artifacts.nodeEntry(first.release));
      const client = HttpClient.withScope(yield* HttpClient.HttpClient);
      const response = yield* client.get(url);
      expect(yield* response.text).toBe(entry);
      const lock = f.path.join(store, "lock.json");
      yield* f.fs.writeFileString(lock, '{"format":1,"plugins":[]}');
      expect(yield* f.install({ platform }).pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
      yield* f.fs.writeFileString(lock, canonicalArtifactJson(first.lock));
      yield* f.fs.remove(f.path.join(store, "installed", digest, "files/node/remote.js"));
      expect(yield* f.install({ platform }).pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
    }).pipe(Effect.scoped, provide),
  );

  it.live("verifies a browser feature with a helper and no project worker, even offline", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const helper = {
        ...target,
        localId: "helper",
        kind: "node-script",
        path: "worker.mjs",
        sha256: sha(worker),
        maxInputBytes: 1024,
        maxOutputBytes: 1024,
        timeoutMs: 1000,
      } as const;
      const withHelper = { ...feature, resources: [helper] } satisfies FeaturePluginRelease;
      const body = manifestBody({ ...manifest, variants: [{ ...variant, release: withHelper }] });
      f.bodies.set(manifestPath, body.replace(sha(worker), "1".repeat(64)));
      expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
      expect(f.requests).toEqual([manifestPath, base + "inventory.json"]);
      f.bodies.set(manifestPath, body);
      const first = yield* f.install();
      expect(first.release).toEqual(withHelper);
      yield* Effect.promise(f.close);
      expect(yield* f.install()).toEqual(first);
      const browser = f.path.join(f.output, "public/federation/installed", inventorySha256);
      yield* f.fs.remove(f.path.join(browser, "web"), { recursive: true });
      expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
      expect(yield* f.fs.readDirectory(browser)).toEqual([]);
    }).pipe(Effect.scoped, provide),
  );

  it.live(
    "fetches only the execution host variant once and verifies the same selection offline",
    () =>
      Effect.gen(function* () {
        const f = yield* setup;
        const other = { ...variant, inventorySha256: "a".repeat(64) };
        f.bodies.set(
          manifestPath,
          manifestBody({
            ...manifest,
            variants: [
              { ...other, libc: "musl" },
              { ...other, architecture: "arm64" },
              { ...other, platform: "darwin", libc: undefined },
              { ...other, minNapi: 999 },
              variant,
            ],
          }),
        );
        const [first, second] = yield* Effect.all([f.install(), f.install()], { concurrency: 2 });
        expect(second).toEqual(first);
        expect(f.requests.toSorted()).toEqual([...f.bodies.keys()].toSorted());
        expect(first.release).toEqual(release);
        expect(first.lock.plugins[0]?.inventorySha256).toBe(inventorySha256);
        const store = f.path.join(f.output, "plugin-artifacts");
        const browser = f.path.join(f.output, "public/federation/installed", inventorySha256);
        expect(yield* f.fs.readDirectory(browser)).toEqual(["web"]);
        expect(yield* f.fs.readDirectory(f.path.join(store, "leases", inventorySha256))).toEqual(
          [],
        );
        expect(yield* readArtifactSelection(store)).toEqual({
          T3CODE_FEATURE_PLUGINS: canonicalArtifactJson({
            format: 1,
            plugins: [{ enabled: true, release }],
          }),
        });
        const originalPin = sha(f.bodies.get(manifestPath)!);
        const upgrade = { ...variant, release: { ...release, releaseId: "v2" } };
        f.bodies.set(
          manifestPath,
          manifestBody({ ...manifest, releaseId: "v2", variants: [upgrade] }),
        );
        expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "conflict" });
        expect(f.requests.toSorted()).toEqual([...f.bodies.keys()].toSorted());
        yield* Effect.promise(f.close);
        expect(yield* f.install({ sha256: originalPin })).toEqual(first);
        const engine = f.path.join(
          store,
          "installed",
          inventorySha256,
          "files/resources/worker.mjs",
        );
        yield* f.fs.chmod(engine, 0o644);
        yield* f.fs.writeFileString(engine, "x".repeat(worker.length));
        yield* f.fs.chmod(engine, 0o444);
        expect(yield* f.install({ sha256: originalPin }).pipe(Effect.flip)).toMatchObject({
          reason: "invalid",
        });
      }).pipe(Effect.scoped, provide),
  );

  it.live("rejects an incompatible host share before fetching the inventory", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      for (const version of [{ effectVersion: "5.0.0" }, { reactVersion: "20.0.0" }]) {
        f.bodies.set(
          manifestPath,
          manifestBody({
            ...manifest,
            variants: [{ ...variant, release: { ...release, ...version } }],
          }),
        );
        expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "unsupported" });
      }
      expect(f.requests).toEqual([manifestPath, manifestPath]);
      expect(yield* f.fs.readDirectory(f.parent)).toEqual([]);
    }).pipe(Effect.scoped, provide),
  );

  it.live("rejects untrusted origins, redirects and a pin over different manifest bytes", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      for (const url of [
        f.url.replace("127.0.0.1", "localhost"),
        f.url.replace("http://", "http://user@"),
      ]) {
        expect(yield* f.install({ manifest: url }).pipe(Effect.flip)).toMatchObject({
          reason: "invalid",
        });
      }
      expect(f.requests).toHaveLength(0);
      expect(
        yield* f.install({ sha256: sha(canonicalArtifactJson(manifest)) }).pipe(Effect.flip),
      ).toMatchObject({ reason: "invalid" });
      f.handlers.set(manifestPath, (res) => res.writeHead(302, { location: "/elsewhere" }).end());
      expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
      expect(f.requests).toEqual([manifestPath, manifestPath]);
      expect(yield* f.fs.readDirectory(f.parent)).toEqual([]);
    }).pipe(Effect.scoped, provide),
  );

  it.live(
    "rejects malformed, mixed, ambiguous and unsupported variants before requesting an inventory",
    () =>
      Effect.gen(function* () {
        const f = yield* setup;
        for (const variants of [
          [{ ...variant, libc: undefined }],
          [{ ...variant, platform: "darwin" }],
          [{ ...variant, url: "https://other.example" }],
          [{ ...variant, release: { ...release, releaseId: "v2" } }],
          [variant, variant],
        ]) {
          f.bodies.set(manifestPath, manifestBody({ ...manifest, variants }));
          expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
        }
        f.bodies.set(
          manifestPath,
          manifestBody({ ...manifest, variants: [{ ...variant, minNapi: 999 }] }),
        );
        expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "unsupported" });
        expect(new Set(f.requests)).toEqual(new Set([manifestPath]));
        expect(yield* f.fs.readDirectory(f.parent)).toEqual([]);
      }).pipe(Effect.scoped, provide),
  );

  it.live(
    "refuses changed inventories and worker resources, including oversized chunked responses",
    () =>
      Effect.gen(function* () {
        const f = yield* setup;
        f.bodies.set(base + "inventory.json", JSON.stringify({ ...inventory, releaseId: "v2" }));
        expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
        f.bodies.set(base + "inventory.json", JSON.stringify(inventory));
        f.bodies.set(manifestPath, manifestBody(manifest).replace(sha(worker), "1".repeat(64)));
        expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
        expect(f.requests).not.toContain(base + "files/node/mf-manifest.json");
        f.bodies.set(manifestPath, manifestBody(manifest));
        f.bodies.set(addon, "x".repeat(files["resources/engine.node.gz"].length));
        expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
        f.handlers.set(addon, (res) => {
          res.write(files["resources/engine.node.gz"]);
          res.end("extra");
        });
        expect(yield* f.install().pipe(Effect.flip)).toMatchObject({ reason: "invalid" });
        expect(yield* f.fs.readDirectory(f.parent)).toEqual([]);
      }).pipe(Effect.scoped, provide),
  );

  it.effect.each(["timeout", "interruption"])(
    "aborts a partial response on %s, releases the output and lets a retry finish",
    (stop) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const started = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<void>();
        const orphan = f.path.join(f.parent, ".plugin-install-" + sha(f.output) + "-orphan");
        const other = f.path.join(
          f.parent,
          ".plugin-install-" + sha(f.output + "-other") + "-live",
        );
        yield* f.fs.makeDirectory(orphan);
        yield* f.fs.makeDirectory(other);
        f.handlers.set(addon, (res) => {
          res.once("close", closed.resolve);
          res.write("partial");
          started.resolve();
        });
        const request = yield* Effect.forkChild(f.install());
        yield* Effect.raceFirst(
          Effect.promise(() => started.promise),
          Fiber.join(request),
        );
        expect(yield* f.fs.exists(f.output)).toBe(false);
        if (stop === "timeout") {
          yield* TestClock.adjust("1 minute");
          expect(yield* Fiber.join(request).pipe(Effect.flip)).toMatchObject({
            reason: "unavailable",
          });
        } else {
          yield* Fiber.interrupt(request);
        }
        yield* Effect.promise(() => closed.promise);
        expect(yield* f.fs.readDirectory(f.parent)).toEqual([f.path.basename(other)]);
        f.handlers.delete(addon);
        expect((yield* f.install()).release).toEqual(release);
      }).pipe(Effect.scoped, provide),
  );
});
