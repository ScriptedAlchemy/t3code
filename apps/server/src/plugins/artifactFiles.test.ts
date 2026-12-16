// @effect-diagnostics nodeBuiltinImport:off -- This suite drives the standalone file/HTTP adapter with real kernel objects.
// @effect-diagnostics globalFetch:off -- Requests exercise the actual bootstrap server without installing an application runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  canonicalArtifactJson,
  type PluginArtifactInventory,
  type PluginArtifactLock,
} from "@t3tools/plugin-api/artifacts";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Option from "effect/Option";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../config.ts";
import * as PluginRegistry from "./PluginRegistry.ts";
import { ArtifactFiles, verifiedNodeInventory } from "./artifactFiles.ts";

const checksum = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

async function fixture(
  options: {
    readonly publicPath?: string;
    readonly remotes?: unknown[];
    readonly asset?: string;
  } = {},
) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-installed-artifacts-"));
  const manifest = JSON.stringify({
    metaData: {
      name: "installed_fixture",
      publicPath: options.publicPath ?? "auto",
      remoteEntry: { path: "", name: "remoteEntry.js", type: "commonjs-module" },
    },
    remotes: options.remotes ?? [],
    exposes: [{ assets: { js: { sync: [options.asset ?? "chunk.js"], async: [] } } }],
    shared: [],
  });
  const contents = {
    "node/mf-manifest.json": manifest,
    "node/remoteEntry.js": "module.exports = {};",
    "node/chunk.js": "module.exports = { version: 1 };",
    "web/mf-manifest.json": manifest,
    "web/remoteEntry.js": "window.installed_fixture = {};",
    "web/chunk.js": "window.installed_fixture.version = 1;",
    "web/style.css": ".fixture { color: red; }",
    "resources/helper.mjs": "process.stdout.write('{}');",
  };
  const inventory: PluginArtifactInventory = {
    format: 1,
    pluginId: "test/installed",
    releaseId: "v1",
    platforms: ["linux"],
    architectures: ["x64"],
    targets: { node: "node/mf-manifest.json", web: "web/mf-manifest.json", resources: "resources" },
    files: Object.entries(contents).map(([path, bytes]) => ({
      path,
      size: Buffer.byteLength(bytes),
      sha256: checksum(bytes),
      mode: 0o444,
    })) as [PluginArtifactInventory["files"][number], ...PluginArtifactInventory["files"]],
  };
  const digest = checksum(canonicalArtifactJson(inventory));
  const source = NodePath.join(root, "staged", digest);
  await NodeFSP.mkdir(source, { recursive: true });
  for (const [name, bytes] of Object.entries(contents)) {
    const file = NodePath.join(source, "files", name);
    await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
    await NodeFSP.writeFile(file, bytes, { mode: 0o644 });
  }
  await NodeFSP.writeFile(NodePath.join(source, "inventory.json"), JSON.stringify(inventory));
  const release = {
    pluginId: inventory.pluginId,
    releaseId: inventory.releaseId,
    artifacts: {
      node: { entry: "https://unavailable.example.test/mf-manifest.json", expose: "./plugin" },
      web: { entry: `/federation/installed/${digest}/web/mf-manifest.json`, expose: "./plugin" },
    },
  };
  const lock: PluginArtifactLock = {
    format: 1,
    plugins: [
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        descriptorSha256: checksum(canonicalArtifactJson(release)),
        inventorySha256: digest,
      },
    ],
  };
  const stores: ArtifactFiles[] = [];
  const open = (selection: PluginArtifactLock = lock, platform = "linux") => {
    const store = new ArtifactFiles(root, selection, platform, "x64");
    stores.push(store);
    return store;
  };
  return {
    root,
    source,
    digest,
    inventory,
    release,
    lock,
    contents,
    open,
    async [Symbol.asyncDispose]() {
      for (const store of stores) await store.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    },
  };
}

describe("installed plugin artifact sets", () => {
  it.live("downloads only on consent, reopens offline and retains opt-outs across releases", () =>
    Effect.gen(function* () {
      const f = yield* Effect.acquireDisposable(Effect.promise(() => fixture()));
      const { pluginId, releaseId } = f.release;
      const release = {
        ...f.release,
        ...featureHostCompatibility,
        format: 1,
        operations: [{ localId: "lookup", version: "1", scope: "thread", access: "read" }],
        contributions: [{ localId: "lookup", kind: "toolbar", order: 1 }],
      };
      const manifest = canonicalArtifactJson({
        format: 1,
        pluginId,
        releaseId,
        variants: [
          {
            platform: "linux",
            architecture: "x64",
            libc: "glibc",
            minNapi: 8,
            release,
            inventorySha256: f.digest,
          },
        ],
      });
      const url = "https://plugins.example.test/federation-artifacts.json";
      const base = new URL("plugin-artifacts/installed/" + f.digest + "/", url);
      const responses = new Map([
        [url, manifest],
        [new URL("inventory.json", base).href, canonicalArtifactJson(f.inventory)],
        ...Object.entries(f.contents).map(
          ([file, body]) => [new URL("files/" + file, base).href, body] as const,
        ),
      ]);
      const requests: string[] = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request.url);
          const body = responses.get(request.url);
          return HttpClientResponse.fromWeb(
            request,
            new Response(body, { status: body === undefined ? 404 : 200 }),
          );
        }),
      );
      const file = NodePath.join(f.root, "catalog.json");
      const writeCatalog = (enabledByDefault: boolean, sha256 = checksum(manifest)) =>
        Effect.promise(() =>
          NodeFSP.writeFile(
            file,
            canonicalArtifactJson({
              format: 1,
              plugins: [
                {
                  pluginId,
                  releaseId,
                  name: "Lookup",
                  description: "Lookup example",
                  manifest: url,
                  sha256,
                  enabledByDefault,
                },
              ],
            }),
          ),
        );
      const boot = <E>(
        check: (registry: PluginRegistry.PluginRegistry["Service"]) => Effect.Effect<void, E>,
      ) =>
        Effect.gen(function* () {
          const context = yield* Layer.build(PluginRegistry.layer);
          yield* check(
            Option.getOrThrow(Context.getOption(context, PluginRegistry.PluginRegistry)),
          );
        }).pipe(
          Effect.provide(ServerConfig.layerTest(f.root, f.root)),
          Effect.provideService(HostProcess.Environment, { T3CODE_PLUGIN_REGISTRY: file }),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Architecture, "x64"),
          Effect.provideService(HostProcess.LinuxLibc, "gnu"),
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provide([NodeServices.layer, NodeCryptoLayer.layer]),
          Effect.scoped,
        );
      const enable = { pluginId, releaseId, sha256: checksum(manifest), enabled: true };
      yield* writeCatalog(false);
      yield* boot((first) =>
        Effect.gen(function* () {
          expect(first.selection.plugins).toEqual([]);
          expect(first.list([]).plugins[0]?.status).toBe("disabled");
          expect(
            yield* first.setEnabled({ ...enable, releaseId: "other" }, []).pipe(Effect.flip),
          ).toMatchObject({ reason: "invalid" });
          expect(
            yield* first.setEnabled({ ...enable, sha256: "0".repeat(64) }, []).pipe(Effect.flip),
          ).toMatchObject({ reason: "conflict" });
          expect(requests).toEqual([]);
          responses.set(url, manifest + " ");
          expect(yield* first.setEnabled(enable, []).pipe(Effect.flip)).toMatchObject({
            reason: "invalid",
          });
          expect(first.list([]).plugins[0]?.status).toBe("disabled");
          responses.set(url, manifest);
          requests.length = 0;
          expect((yield* first.setEnabled(enable, [])).plugins[0]?.status).toBe("pending-enable");
          expect(first.installations.size).toBe(0);
          expect(requests.toSorted()).toEqual([...responses.keys()].toSorted());
        }),
      );
      responses.clear();
      requests.length = 0;
      yield* writeCatalog(true, "f".repeat(64));
      yield* boot((host) =>
        Effect.sync(() => expect(host.list([]).plugins[0]?.status).toBe("disabled")),
      );
      yield* writeCatalog(true);
      yield* boot((second) =>
        Effect.gen(function* () {
          const active = [
            { pluginId, releaseId, available: true, hostApiVersion: "1", operations: [] },
          ];
          expect(second.selection.plugins).toEqual([{ enabled: true, release }]);
          expect(second.list(active).plugins[0]?.status).toBe("active");
          expect(second.list([]).plugins[0]?.status).toBe("unavailable");
          expect(
            (yield* second.setEnabled({ ...enable, enabled: false }, active)).plugins[0]?.status,
          ).toBe("pending-disable");
        }),
      );
      yield* writeCatalog(true, "b".repeat(64));
      yield* boot((host) =>
        Effect.sync(() => expect(host.list([]).plugins[0]?.status).toBe("disabled")),
      );
      expect(requests).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it("cold-loads a verified complete set offline and serves only leased bytes before host routes exist", async () => {
    await using f = await fixture();
    const store = f.open();
    const entry = await store.nodeEntry(f.release);
    expect(verifiedNodeInventory(entry)).toBe(f.digest);
    expect(verifiedNodeInventory(new URL("chunk.js", entry).href)).toBeUndefined();
    expect(await (await fetch(entry)).json()).toMatchObject({ metaData: { publicPath: "auto" } });
    expect(await (await fetch(new URL("chunk.js", entry))).text()).toBe(
      f.contents["node/chunk.js"],
    );
    expect((await fetch(new URL("unknown.js", entry))).status).toBe(404);
    expect((await fetch(new URL("%2e%2e/resources/helper.mjs", entry))).status).toBe(404);
    expect(store.resourceRoot(f.release)).toBe(
      NodePath.join(f.root, "installed", f.digest, "files/resources"),
    );
    expect(new TextDecoder().decode(await store.webAsset(f.digest, "web/chunk.js"))).toBe(
      f.contents["web/chunk.js"],
    );
    await expect(store.webAsset("a".repeat(64), "web/chunk.js")).rejects.toThrow();
    await expect(store.webAsset(f.digest, "node/chunk.js")).rejects.toThrow();
    await expect(store.webAsset(f.digest, "web/../resources/helper.mjs")).rejects.toThrow();
    const browser = NodePath.join(f.root, "browser");
    await store.stageWeb(f.release, browser);
    expect(
      await NodeFSP.readFile(
        NodePath.join(browser, f.release.artifacts.web.entry, "../style.css"),
        "utf8",
      ),
    ).toBe(f.contents["web/style.css"]);
    await NodeFSP.rm(NodePath.join(f.root, "staged"), { recursive: true });
    await store.close();
    await expect(store.webAsset(f.digest, "web/chunk.js")).rejects.toThrow();
    expect(verifiedNodeInventory(entry)).toBeUndefined();
    const restarted = f.open();
    const nextEntry = await restarted.nodeEntry(f.release);
    expect(nextEntry).not.toBe(entry);
    expect(verifiedNodeInventory(nextEntry)).toBe(f.digest);
    expect(await (await fetch(new URL("chunk.js", nextEntry))).text()).toBe(
      f.contents["node/chunk.js"],
    );
  });

  it.each([
    "extra",
    "missing",
    "modified",
    "symlink",
    "directory-link",
    "executable",
    "hardlink",
  ] as const)("rejects a %s staged tree without publishing any candidate", async (kind) => {
    await using f = await fixture();
    const file = NodePath.join(f.source, "files/node/chunk.js");
    if (kind === "extra")
      await NodeFSP.writeFile(NodePath.join(f.source, "files/node/unlisted.js"), "extra");
    if (kind === "missing") await NodeFSP.unlink(file);
    if (kind === "modified") await NodeFSP.writeFile(file, "changed");
    if (kind === "executable") await NodeFSP.chmod(file, 0o755);
    if (kind === "hardlink") await NodeFSP.link(file, NodePath.join(f.root, "borrowed-hardlink"));
    if (kind === "symlink") {
      await NodeFSP.unlink(file);
      await NodeFSP.symlink(NodePath.join(f.source, "files/node/remoteEntry.js"), file);
    }
    if (kind === "directory-link") {
      await NodeFSP.rename(
        NodePath.join(f.source, "files/node"),
        NodePath.join(f.root, "external-node"),
      );
      await NodeFSP.symlink(
        NodePath.join(f.root, "external-node"),
        NodePath.join(f.source, "files/node"),
      );
    }
    await expect(f.open().nodeEntry(f.release)).rejects.toThrow();
    await expect(NodeFSP.stat(NodePath.join(f.root, "installed", f.digest))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.each([
    { publicPath: "https://unapproved.example.test/" },
    {
      remotes: [{ name: "unapproved", entry: "https://unapproved.example.test/mf-manifest.json" }],
    },
    { asset: "../outside.js" },
    { asset: "missing.js" },
  ])("rejects manifest code outside the complete inventory: %j", async (options) => {
    await using f = await fixture(options);
    await expect(f.open().nodeEntry(f.release)).rejects.toThrow();
  });

  it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses a FIFO inventory without a writer",
    async () => {
      await using f = await fixture();
      const inventory = NodePath.join(f.source, "inventory.json");
      await NodeFSP.unlink(inventory);
      NodeChildProcess.execFileSync("mkfifo", [inventory]);
      await expect(f.open().nodeEntry(f.release)).rejects.toThrow("Invalid artifact file");
    },
  );

  it("rejects descriptor, inventory and target mismatches before returning a loadable URL", async () => {
    await using f = await fixture();
    await expect(f.open().nodeEntry({ ...f.release, releaseId: "changed" })).rejects.toThrow();
    await expect(f.open(f.lock, "darwin").nodeEntry(f.release)).rejects.toThrow();
    await NodeFSP.writeFile(
      NodePath.join(f.source, "inventory.json"),
      JSON.stringify({ ...f.inventory, releaseId: "changed" }),
    );
    const installed = NodePath.join(f.root, "installed", f.digest);
    await NodeFSP.rm(installed, { recursive: true, force: true });
    await expect(f.open().nodeEntry(f.release)).rejects.toThrow();
  });

  it("keeps leased and distribution-retained releases while collecting only unselected immutable assets", async () => {
    await using f = await fixture();
    const owner = f.open();
    await owner.nodeEntry(f.release);
    const mutable = NodePath.join(f.root, "user-data", "models.md");
    await NodeFSP.mkdir(NodePath.dirname(mutable));
    await NodeFSP.writeFile(mutable, "User-owned preferences");
    const collector = f.open({ format: 1, plugins: [] });
    expect(await collector.collect()).toEqual([]);
    await owner.close();
    expect(await f.open().collect()).toEqual([]);
    expect(await collector.collect()).toEqual([f.digest]);
    expect(await NodeFSP.readFile(mutable, "utf8")).toBe("User-owned preferences");
  });

  it("reclaims a crashed owner's lease when reopening the selected artifact", async () => {
    await using f = await fixture();
    const owner = f.open();
    await owner.nodeEntry(f.release);
    const leases = NodePath.join(f.root, "leases", f.digest);
    const [active] = await NodeFSP.readdir(leases);
    expect(active).toBeDefined();

    const crashed = NodeChildProcess.spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
    expect(crashed.status).toBe(0);
    await NodeFSP.writeFile(
      NodePath.join(leases, "abandoned"),
      JSON.stringify({ pid: crashed.pid }),
    );
    const reopened = f.open();
    await reopened.nodeEntry(f.release);
    await reopened.close();

    expect(await NodeFSP.readdir(leases)).toEqual([active]);
  });

  it("refuses corrupted installed bytes without falling back to mutable staging or a network origin", async () => {
    await using f = await fixture();
    const store = f.open();
    const entry = await store.nodeEntry(f.release);
    const file = NodePath.join(f.root, "installed", f.digest, "files/node/chunk.js");
    await NodeFSP.chmod(file, 0o644);
    await NodeFSP.writeFile(file, "changed");
    await NodeFSP.chmod(file, 0o444);
    expect((await fetch(new URL("chunk.js", entry))).status).toBe(404);
    await expect(f.open().nodeEntry(f.release)).rejects.toThrow();
  });

  it("seeds a writable runtime cache from packaged assets and rejects extra published browser files", async () => {
    await using f = await fixture();
    const store = f.open();
    await store.acquire(f.release);
    const packaged = NodePath.join(f.root, "packaged");
    await NodeFSP.mkdir(packaged);
    await NodeFSP.cp(NodePath.join(f.root, "installed"), NodePath.join(packaged, "installed"), {
      recursive: true,
    });
    const seeded = new ArtifactFiles(
      NodePath.join(f.root, "runtime-cache"),
      f.lock,
      "linux",
      "x64",
      packaged,
    );
    try {
      const entry = await seeded.nodeEntry(f.release);
      expect(await (await fetch(new URL("chunk.js", entry))).text()).toBe(
        f.contents["node/chunk.js"],
      );
      expect(await NodeFSP.readdir(packaged)).toEqual(["installed"]);
      const browser = NodePath.join(f.root, "browser");
      await seeded.stageWeb(f.release, browser);
      await NodeFSP.writeFile(
        NodePath.join(browser, "federation/installed", f.digest, "web/extra.js"),
        "unapproved",
      );
      await expect(seeded.stageWeb(f.release, browser)).rejects.toThrow();
    } finally {
      await seeded.close();
    }
  });
});
