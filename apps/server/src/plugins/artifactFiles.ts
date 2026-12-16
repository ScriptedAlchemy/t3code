// @effect-diagnostics nodeBuiltinImport:off -- This adapter owns no-follow file handles and the pre-readiness loopback asset server.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import {
  PluginArtifactInventory,
  PluginArtifactLock,
  assertPluginArtifactPath,
  canonicalArtifactJson,
  validatePluginArtifactInventory,
} from "@t3tools/plugin-api/artifacts";
import * as Schema from "effect/Schema";

import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";

const decodeInventory = Schema.decodeUnknownSync(PluginArtifactInventory);
const decodeLock = Schema.decodeUnknownSync(PluginArtifactLock);
export const artifactSha256 = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
const identity = (value: { readonly pluginId: string; readonly releaseId: string }) =>
  JSON.stringify([value.pluginId, value.releaseId]);
type InventoryFile = PluginArtifactInventory["files"][number];
const verifiedNodeEntries = new Map<string, string>();

export const verifiedNodeInventory = (entry: string): string | undefined =>
  verifiedNodeEntries.get(entry);

export interface ArtifactRelease {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly artifacts: {
    readonly node?: { readonly entry: string };
    readonly web?: { readonly entry: string };
  };
}

export function pluginArtifactLock(
  release: ArtifactRelease,
  inventorySha256: string,
): PluginArtifactLock {
  return {
    format: 1,
    plugins: [
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        descriptorSha256: artifactSha256(canonicalArtifactJson(release)),
        inventorySha256,
      },
    ],
  };
}

async function readRegular(file: string, limit: number): Promise<Buffer> {
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || (stat.mode & 0o6000) !== 0)
      throw new Error("Invalid artifact file.");
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error("Artifact file changed while reading.");
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

export const artifactMetadataLimit = 8_388_608;

export async function readArtifactMetadata(file: string) {
  if (!(await NodeFSP.lstat(file)).isFile()) throw new Error("Invalid artifact file.");
  return readRegular(file, artifactMetadataLimit);
}

export function decodeArtifactInventory(
  bytes: Uint8Array,
  target: {
    readonly inventorySha256: string;
    readonly release: ArtifactRelease;
    readonly platform: string;
    readonly architecture: string;
  },
): PluginArtifactInventory {
  const { inventorySha256, release, platform, architecture } = target;
  const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (artifactSha256(canonicalArtifactJson(raw)) !== inventorySha256)
    throw new Error("Artifact inventory digest differs from the distribution lock.");
  const inventory = decodeInventory(raw, { onExcessProperty: "error" });
  validatePluginArtifactInventory(inventory);
  if (
    inventory.pluginId !== release.pluginId ||
    inventory.releaseId !== release.releaseId ||
    !inventory.platforms.some((value) => value === platform) ||
    !inventory.architectures.some((value) => value === architecture) ||
    (release.artifacts.node !== undefined && inventory.targets.node === undefined)
  )
    throw new Error("Installed artifact identity or target is incompatible.");
  if (
    release.artifacts.web !== undefined &&
    (inventory.targets.web === undefined ||
      release.artifacts.web.entry !==
        `/federation/installed/${inventorySha256}/${inventory.targets.web}`)
  )
    throw new Error("Browser selection must use the immutable application-origin artifact.");
  return inventory;
}

async function readVerified(
  directory: string,
  file: InventoryFile,
  installed: boolean,
  subtree = "files",
): Promise<Buffer> {
  const pathname = NodePath.join(directory, subtree, file.path);
  const stat = await NodeFSP.lstat(pathname);
  const mode = stat.mode & 0o777;
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (mode & 0o111) !== (file.mode & 0o111) ||
    (installed && mode !== file.mode)
  )
    throw new Error("Artifact file modes differ from the inventory.");
  const bytes = await readRegular(pathname, file.size);
  if (bytes.length !== file.size || artifactSha256(bytes) !== file.sha256)
    throw new Error("Artifact bytes differ from the inventory.");
  return bytes;
}

async function verifyTree(
  directory: string,
  inventory: PluginArtifactInventory,
  installed: boolean,
  subtree = "files",
): Promise<void> {
  const expected = new Map(inventory.files.map((file) => [file.path, file]));
  const walk = async (relative: string): Promise<void> => {
    const absolute = NodePath.join(directory, subtree, relative);
    if (!(await NodeFSP.lstat(absolute)).isDirectory())
      throw new Error("Invalid artifact directory.");
    for (const entry of await NodeFSP.readdir(absolute, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      assertPluginArtifactPath(name);
      if (entry.isDirectory()) {
        if (![...expected.keys()].some((file) => file.startsWith(`${name}/`)))
          throw new Error("Artifact contains an undeclared directory.");
        await walk(name);
      } else {
        const file = expected.get(name);
        if (!entry.isFile() || file === undefined)
          throw new Error("Artifact contains an undeclared file.");
        await readVerified(directory, file, installed, subtree);
        expected.delete(name);
      }
    }
  };
  await walk("");
  if (expected.size !== 0) throw new Error("Artifact is missing declared files.");
  for (const target of [inventory.targets.node, inventory.targets.web]) {
    if (target === undefined) continue;
    const bytes = await readVerified(
      directory,
      inventory.files.find((file) => file.path === target)!,
      installed,
      subtree,
    );
    validateManifest(JSON.parse(bytes.toString("utf8")), target, inventory);
  }
}

function validateManifest(
  input: unknown,
  manifest: string,
  inventory: PluginArtifactInventory,
): void {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid federation manifest.");
  const value = input as Record<string, unknown>;
  const metadata = value.metaData as Record<string, unknown> | undefined;
  if (
    metadata === undefined ||
    (metadata.publicPath !== "auto" &&
      metadata.publicPath !== "" &&
      metadata.publicPath !== undefined) ||
    (metadata.getPublicPath !== undefined && metadata.getPublicPath !== "") ||
    (value.remotes !== undefined && (!Array.isArray(value.remotes) || value.remotes.length > 0))
  )
    throw new Error("Installed manifests cannot load code outside their verified artifact set.");
  const base = NodePath.posix.dirname(manifest);
  const checkAsset = (asset: unknown): void => {
    if (typeof asset !== "string") throw new Error("Invalid federation asset.");
    assertPluginArtifactPath(asset);
    const file = base === "." ? asset : `${base}/${asset}`;
    if (!inventory.files.some((entry) => entry.path === file))
      throw new Error("Federation asset is absent from the installed inventory.");
  };
  const remoteEntry = metadata.remoteEntry as Record<string, unknown> | undefined;
  if (!remoteEntry || typeof remoteEntry.name !== "string" || typeof remoteEntry.path !== "string")
    throw new Error("Installed manifests must declare their entry.");
  checkAsset(`${remoteEntry.path}${remoteEntry.name}`);
  const assets = (input: unknown): void => {
    if (input === null || typeof input !== "object") return;
    if (Array.isArray(input)) {
      for (const value of input) assets(value);
      return;
    }
    for (const [key, value] of Object.entries(input)) {
      if ((key === "sync" || key === "async") && Array.isArray(value)) {
        for (const file of value) checkAsset(file);
      } else assets(value);
    }
  };
  assets(value.exposes);
  assets(value.shared);
}

interface InstalledArtifact {
  readonly inventory: PluginArtifactInventory;
  readonly directory: string;
  readonly digest: string;
}

export class ArtifactFiles {
  readonly #root: string;
  readonly #lock: PluginArtifactLock;
  readonly #platform: string;
  readonly #architecture: string;
  readonly #seedRoot: string | undefined;
  readonly #active = new Map<string, InstalledArtifact>();
  readonly #leases = new Set<string>();
  readonly #nodeEntries = new Set<string>();
  readonly #nonce = NodeCrypto.randomUUID();
  #tail: Promise<void> = Promise.resolve();
  #server: NodeHttp.Server | undefined;
  #origin: string | undefined;
  #closed = false;

  constructor(
    root: string,
    lock: unknown,
    platform: string,
    architecture: string,
    seedRoot?: string,
  ) {
    this.#root = NodePath.resolve(root);
    this.#lock = decodeLock(lock);
    this.#platform = platform;
    this.#architecture = architecture;
    this.#seedRoot = seedRoot;
    const descriptors = new Set<string>();
    for (const plugin of this.#lock.plugins) {
      if (descriptors.has(plugin.descriptorSha256)) throw new Error("Duplicate locked descriptor.");
      descriptors.add(plugin.descriptorSha256);
    }
  }

  async #exclusive<T>(body: () => Promise<T>): Promise<T> {
    const operation = this.#tail.then(async () => {
      if (this.#closed) throw new Error("Artifact store is closed.");
      await NodeFSP.mkdir(this.#root, { recursive: true });
      if (!(await NodeFSP.lstat(this.#root)).isDirectory())
        throw new Error("Invalid artifact store root.");
      const release = await acquireServiceSelectionLock(NodePath.join(this.#root, "artifacts"));
      try {
        return await body();
      } finally {
        release();
      }
    });
    this.#tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async #readInventory(directory: string, digest: string, release: ArtifactRelease) {
    if (!(await NodeFSP.lstat(directory)).isDirectory())
      throw new Error("Invalid artifact directory.");
    const bytes = await readArtifactMetadata(NodePath.join(directory, "inventory.json"));
    return decodeArtifactInventory(bytes, {
      inventorySha256: digest,
      release,
      platform: this.#platform,
      architecture: this.#architecture,
    });
  }

  async #install(digest: string, release: ArtifactRelease): Promise<InstalledArtifact> {
    const installedRoot = NodePath.join(this.#root, "installed");
    await NodeFSP.mkdir(installedRoot, { recursive: true });
    if (!(await NodeFSP.lstat(installedRoot)).isDirectory())
      throw new Error("Invalid installed artifact root.");
    const directory = NodePath.join(installedRoot, digest);
    try {
      const inventory = await this.#readInventory(directory, digest, release);
      await verifyTree(directory, inventory, true);
      return { inventory, directory, digest };
    } catch (error) {
      if (!isMissing(error)) throw error;
      // An incomplete published set is corruption; only an absent set can be installed.
      if (
        await NodeFSP.lstat(directory).then(
          () => true,
          (error: unknown) => {
            if (isMissing(error)) return false;
            throw error;
          },
        )
      )
        throw new Error("An installed artifact is incomplete.", { cause: error });
    }
    const source =
      this.#seedRoot === undefined
        ? NodePath.join(this.#root, "staged", digest)
        : NodePath.join(this.#seedRoot, "installed", digest);
    if (!(await NodeFSP.lstat(NodePath.dirname(source))).isDirectory())
      throw new Error("Invalid staged artifact root.");
    const inventory = await this.#readInventory(source, digest, release);
    await verifyTree(source, inventory, false);
    const temporary = await NodeFSP.mkdtemp(NodePath.join(installedRoot, ".install-"));
    try {
      for (const file of inventory.files) {
        const target = NodePath.join(temporary, "files", file.path);
        await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
        await NodeFSP.writeFile(target, await readVerified(source, file, false), {
          mode: file.mode,
          flag: "wx",
        });
        await NodeFSP.chmod(target, file.mode);
      }
      await NodeFSP.writeFile(
        NodePath.join(temporary, "inventory.json"),
        canonicalArtifactJson(inventory),
        {
          mode: 0o444,
          flag: "wx",
        },
      );
      await verifyTree(temporary, inventory, true);
      await NodeFSP.rename(temporary, directory);
      return { inventory, directory, digest };
    } finally {
      await NodeFSP.rm(temporary, { recursive: true, force: true });
    }
  }

  async acquire(release: ArtifactRelease): Promise<InstalledArtifact> {
    return this.#exclusive(async () => {
      const descriptor = artifactSha256(canonicalArtifactJson(release));
      const locked = this.#lock.plugins.find((entry) => entry.descriptorSha256 === descriptor);
      if (!locked || locked.pluginId !== release.pluginId || locked.releaseId !== release.releaseId)
        throw new Error("Release is not selected by the distribution lock.");
      const installed = await this.#install(locked.inventorySha256, release);
      const active = this.#active.get(identity(release));
      if (active !== undefined && active.digest !== installed.digest)
        throw new Error("A release identity cannot select different installed artifacts.");
      const leases = NodePath.join(this.#root, "leases", installed.digest);
      await NodeFSP.mkdir(leases, { recursive: true });
      if (
        !(await NodeFSP.lstat(NodePath.dirname(leases))).isDirectory() ||
        !(await NodeFSP.lstat(leases)).isDirectory()
      )
        throw new Error("Invalid artifact lease directory.");
      const lease = NodePath.join(leases, this.#nonce);
      if (!this.#leases.has(lease)) {
        await this.#retainLiveLeases(leases);
        await NodeFSP.writeFile(lease, JSON.stringify({ pid: process.pid }), {
          flag: "wx",
          mode: 0o600,
        });
        this.#leases.add(lease);
      }
      this.#active.set(identity(release), installed);
      return installed;
    });
  }

  async nodeEntry(release: ArtifactRelease): Promise<string> {
    const installed = await this.acquire(release);
    const entry = installed.inventory.targets.node;
    if (entry === undefined) throw new Error("Installed release has no Node artifact.");
    return this.#exclusive(async () => {
      if (this.#origin === undefined) {
        const server = NodeHttp.createServer((request, response) => {
          void this.#serve(request, response).catch(() => {
            if (!response.headersSent) response.writeHead(404);
            response.end();
          });
        });
        server.requestTimeout = 5_000;
        server.headersTimeout = 5_000;
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        });
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("Artifact server has no address.");
        this.#server = server;
        this.#origin = `http://127.0.0.1:${address.port}`;
      }
      const url = `${this.#origin}/${this.#nonce}/${installed.digest}/${entry}`;
      verifiedNodeEntries.set(url, installed.digest);
      this.#nodeEntries.add(url);
      return url;
    });
  }

  async #serve(
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ): Promise<void> {
    const prefix = `/${this.#nonce}/`;
    if (
      this.#closed ||
      (request.method !== "GET" && request.method !== "HEAD") ||
      request.headers.host !== this.#origin?.slice("http://".length) ||
      !request.url?.startsWith(prefix)
    )
      throw new Error("Invalid artifact request.");
    const [digest, ...parts] = request.url.slice(prefix.length).split("/");
    const filePath = parts.join("/");
    assertPluginArtifactPath(filePath);
    const artifact = [...this.#active.values()].find((value) => value.digest === digest);
    const file = artifact?.inventory.files.find((value) => value.path === filePath);
    const node = artifact?.inventory.targets.node;
    if (
      !artifact ||
      !file ||
      node === undefined ||
      !file.path.startsWith(`${NodePath.posix.dirname(node)}/`)
    )
      throw new Error("Artifact is not leased for Node loading.");
    const bytes = await readVerified(artifact.directory, file, true);
    response.writeHead(200, {
      "content-type": file.path.endsWith(".json") ? "application/json" : "application/javascript",
      "content-length": bytes.length,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(request.method === "HEAD" ? undefined : bytes);
  }

  async webAsset(digest: string, path: string): Promise<Uint8Array> {
    assertPluginArtifactPath(path);
    const artifact = [...this.#active.values()].find((entry) => entry.digest === digest);
    const web = artifact?.inventory.targets.web;
    const file = artifact?.inventory.files.find((entry) => entry.path === path);
    if (
      this.#closed ||
      !artifact ||
      !web ||
      !file ||
      !path.startsWith(NodePath.posix.dirname(web) + "/")
    )
      throw new Error("Artifact is not leased for browser loading.");
    return readVerified(artifact.directory, file, true);
  }

  resourceRoot(release: {
    readonly pluginId: string;
    readonly releaseId: string;
  }): string | undefined {
    const installed = this.#active.get(identity(release));
    const resources = installed?.inventory.targets.resources;
    return installed && resources
      ? NodePath.join(installed.directory, "files", resources)
      : undefined;
  }

  async stageWeb(release: ArtifactRelease, publicRoot: string): Promise<void> {
    const installed = await this.acquire(release);
    if (installed.inventory.targets.web === undefined) return;
    const parent = NodePath.join(publicRoot, "federation", "installed");
    await NodeFSP.mkdir(parent, { recursive: true });
    const destination = NodePath.join(parent, installed.digest);
    const webRoot = NodePath.posix.dirname(installed.inventory.targets.web);
    const files = installed.inventory.files.filter((file) =>
      file.path.startsWith(`${webRoot}/`),
    ) as [InventoryFile, ...InventoryFile[]];
    const webInventory: PluginArtifactInventory = {
      ...installed.inventory,
      targets: { web: installed.inventory.targets.web },
      files,
    };
    if (await existingDirectory(destination))
      return verifyTree(destination, webInventory, true, "");
    const temporary = await NodeFSP.mkdtemp(NodePath.join(parent, ".stage-"));
    try {
      for (const file of files) {
        const target = NodePath.join(temporary, file.path);
        await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
        await NodeFSP.writeFile(target, await readVerified(installed.directory, file, true), {
          mode: file.mode,
        });
        await NodeFSP.chmod(target, file.mode);
      }
      await verifyTree(temporary, webInventory, true, "");
      try {
        await NodeFSP.rename(temporary, destination);
      } catch (error) {
        if (!hasCode(error, "EEXIST") && !hasCode(error, "ENOTEMPTY")) throw error;
        await verifyTree(destination, webInventory, true, "");
      }
    } finally {
      await NodeFSP.rm(temporary, { recursive: true, force: true });
    }
  }

  async #retainLiveLeases(directory: string): Promise<boolean> {
    let live = false;
    for (const name of await NodeFSP.readdir(directory)) {
      const file = NodePath.join(directory, name);
      let pid: unknown;
      try {
        ({ pid } = JSON.parse((await readRegular(file, 512)).toString("utf8")) as {
          pid?: unknown;
        });
      } catch (error) {
        if (!isMissing(error)) live = true;
        continue;
      }
      if (!Number.isSafeInteger(pid) || Number(pid) <= 0) {
        live = true;
        continue;
      }
      try {
        process.kill(Number(pid), 0);
        live = true;
      } catch (error) {
        if (hasCode(error, "ESRCH")) await NodeFSP.rm(file, { force: true });
        else live = true;
      }
    }
    return live;
  }

  async collect(): Promise<ReadonlyArray<string>> {
    return this.#exclusive(async () => {
      const protectedDigests = new Set(this.#lock.plugins.map((entry) => entry.inventorySha256));
      const parent = NodePath.join(this.#root, "installed");
      if (!(await existingDirectory(parent))) return [];
      const entries = await NodeFSP.readdir(parent, { withFileTypes: true });
      const leasesRoot = NodePath.join(this.#root, "leases");
      await existingDirectory(leasesRoot);
      const removed: string[] = [];
      for (const entry of entries) {
        if (
          !entry.isDirectory() ||
          !/^[a-f0-9]{64}$/.test(entry.name) ||
          protectedDigests.has(entry.name)
        )
          continue;
        const leases = NodePath.join(this.#root, "leases", entry.name);
        if ((await existingDirectory(leases)) && (await this.#retainLiveLeases(leases))) continue;
        await NodeFSP.rm(NodePath.join(parent, entry.name), { recursive: true });
        removed.push(entry.name);
      }
      return removed;
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#tail;
    this.#active.clear();
    for (const entry of this.#nodeEntries) verifiedNodeEntries.delete(entry);
    this.#nodeEntries.clear();
    if (this.#server !== undefined) {
      this.#server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        this.#server!.close((error) => (error ? reject(error) : resolve())),
      );
    }
    for (const lease of this.#leases) await NodeFSP.rm(lease, { force: true });
    this.#leases.clear();
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === code;
}
const isMissing = (error: unknown) => hasCode(error, "ENOENT");

async function existingDirectory(directory: string): Promise<boolean> {
  try {
    if (!(await NodeFSP.lstat(directory)).isDirectory())
      throw new Error("Artifact directory cannot be a link or special file.");
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}
