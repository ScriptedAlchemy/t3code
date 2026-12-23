// oxlint-disable effecttsgo/node-builtin-import -- Format 1 shares Effect core only. This Node remote owns the native worker and its private staging directory.
import * as NodeBuffer from "node:buffer";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeSea from "node:sea";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import {
  FeatureCompanion,
  type FeatureCheckout,
  type FeatureCompanionFiles,
} from "@t3tools/plugin-api/feature-server";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  maxMetadataBytes,
  resourceDirectory,
  selectArtifact,
  isSha256,
  type HostTarget,
} from "./artifacts.ts";
import { limit, SymbolLocation } from "./operation.ts";

const encodeFrame = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

type SearchFailureReason =
  | "staging"
  | "input-size"
  | "busy"
  | "launch"
  | "killed"
  | "exit"
  | "worker-unavailable"
  | "invalid-reply";

function searchFailure(reason: SearchFailureReason) {
  return Effect.andThen(
    Effect.logDebug("TraceDecay search unavailable", { reason }),
    Effect.fail("unavailable" as const),
  );
}

// The host logs this code with the repair command. Other failures say nothing about the files.
const isDamaged = Schema.is(FeatureResourceError);
const damaged = () => new FeatureResourceError({ code: "integrity" });

async function readVerified(path: string, maximum: number, sha256: string, signal: AbortSignal) {
  try {
    return await readPinned(path, maximum, sha256, signal);
  } catch (cause) {
    throw signal.aborted ? cause : damaged();
  }
}

async function readPinned(path: string, maximum: number, sha256: string, signal: AbortSignal) {
  const info = await NodeFSP.lstat(path);
  if (!info.isFile() || info.size > maximum) throw new Error("Invalid artifact size or type");
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const flags = NodeProcess.platform === "win32" ? O_RDONLY : O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  const file = await NodeFSP.open(path, flags);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.size !== info.size)
      throw new Error("Artifact changed during read");
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const bytes = buffer.subarray(0, offset);
    if (offset !== info.size || NodeCrypto.hash("sha256", bytes) !== sha256) {
      throw new Error("Invalid artifact digest or size");
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function hostTarget(): HostTarget {
  const { platform, arch, versions, report } = NodeProcess;
  const header =
    platform === "linux"
      ? (report.getReport() as { header: { glibcVersionRuntime?: string } }).header
      : undefined;
  return {
    platform,
    architecture: arch,
    libc: header?.glibcVersionRuntime ? "glibc" : undefined,
    napi: Number(versions.napi),
  };
}

function companionSource(companion: FeatureCompanionFiles | undefined) {
  const { T3_TRACEDECAY_PACKAGE_DIR: source, T3_TRACEDECAY_PACKAGE_SHA256: digest } =
    NodeProcess.env;
  // Half an override is a mistake to report, not a reason to run the installed companion.
  if (source || digest) {
    if (!source || !NodePath.isAbsolute(source) || !isSha256(digest)) {
      throw new Error("Missing TraceDecay package directory or pin");
    }
    return {
      root: source,
      manifestPath: NodePath.join(source, "federation-artifacts.json"),
      digest,
      artifactPath: (inventorySha256: string) => ["plugin-artifacts", "installed", inventorySha256],
    };
  }
  if (!companion || !isSha256(companion.manifestSha256)) {
    throw new Error("No TraceDecay companion is set up");
  }
  return {
    root: companion.directory,
    manifestPath: companion.manifestPath,
    digest: companion.manifestSha256,
    artifactPath: () => [],
  };
}

async function resourcePins(companion: FeatureCompanionFiles | undefined, signal: AbortSignal) {
  if (NodeSea.isSea()) throw new Error("A Node executable is required");
  const { root, manifestPath, digest, artifactPath } = companionSource(companion);
  const manifest = await readVerified(manifestPath, maxMetadataBytes, digest, signal);
  const artifact = selectArtifact(manifest.toString("utf8"), hostTarget());
  const installed = artifactPath(artifact.inventorySha256);
  const inventory = await readVerified(
    NodePath.join(root, ...installed, "inventory.json"),
    maxMetadataBytes,
    artifact.inventorySha256,
    signal,
  );
  const resources = resourceDirectory(inventory.toString("utf8"), artifact);
  let directory = root;
  for (const part of [...installed, "files", ...resources.split("/")]) {
    directory = NodePath.join(directory, part);
    const info = await NodeFSP.lstat(directory).catch(() => undefined);
    if (!info?.isDirectory()) throw damaged();
  }
  return { source: directory, engine: artifact.engine, addon: artifact.addon };
}

async function stageResources(
  directory: string,
  companion: FeatureCompanionFiles | undefined,
  signal: AbortSignal,
) {
  const { source, engine, addon } = await resourcePins(companion, signal);
  const helper = await readVerified(
    NodePath.join(source, "engine.mjs"),
    engine.size,
    engine.sha256,
    signal,
  );
  const packed = await readVerified(
    NodePath.join(source, "engine.node.gz"),
    addon.size,
    addon.sha256,
    signal,
  );
  if (helper.length !== engine.size || packed.length !== addon.size)
    throw new Error("Unexpected resource size");

  const hash = NodeCrypto.createHash("sha256");
  let size = 0;
  const verifyExpanded = new NodeStream.Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > addon.gzip.size) {
        callback(damaged());
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await NodeStreamPromises.pipeline(
    NodeStream.Readable.from([packed]),
    NodeZlib.createGunzip({ chunkSize: 256 * 1024 }),
    verifyExpanded,
    NodeFS.createWriteStream(NodePath.join(directory, "engine.node"), { flags: "wx", mode: 0o400 }),
    { signal },
  );
  if (size !== addon.gzip.size || hash.digest("hex") !== addon.gzip.sha256) throw damaged();
  await NodeFSP.writeFile(NodePath.join(directory, "engine.mjs"), helper, {
    signal,
    flag: "wx",
    mode: 0o400,
  });
}

export const stageWorker = Effect.fn("TraceDecay.stageWorker")(function* () {
  // The host supplies this module at run time. Older hosts have no such export and use the variables.
  const reference: typeof FeatureCompanion | undefined = FeatureCompanion;
  const companion = reference && (yield* reference);
  const directory = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-symbol-search-")),
      catch: (): SearchFailureReason => "staging",
    }).pipe(Effect.catch(searchFailure)),
    (path) =>
      Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true, maxRetries: 3 })),
  );
  yield* Effect.callback<void, "unavailable" | FeatureResourceError>((resume, signal) => {
    const staged = stageResources(directory, companion, signal).then(
      () => resume(Effect.void),
      (cause: unknown) => resume(isDamaged(cause) ? Effect.fail(cause) : searchFailure("staging")),
    );
    return Effect.promise(() => staged);
  });
  return directory;
});

const commit = Schema.NullOr(
  Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)),
);
const reportedUnavailable = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Literal(1),
      value: Schema.Struct({ state: Schema.Literal("unavailable") }),
    }),
  ),
);
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Literal(1),
      value: Schema.Struct({
        operation: Schema.Literal("search"),
        checkoutPath: Schema.String,
        matches: Schema.Array(Schema.Struct({ symbol: SymbolLocation })).check(
          Schema.isMaxLength(limit),
        ),
        index: Schema.optionalKey(
          Schema.Struct({
            state: Schema.Literal("partial"),
            indexedCommit: commit,
            headCommit: commit,
            changedFiles: Schema.Literal(0),
            changedPaths: Schema.Tuple([]),
          }),
        ),
        coverage: Schema.Struct({
          state: Schema.Literal("partial"),
          filesIndexed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
          resultLimitReached: Schema.Boolean,
        }),
      }),
    }),
  ),
);

export function decodeReply(stdout: string, checkoutPath: string) {
  const { value } = decode(stdout);
  if (value.checkoutPath !== checkoutPath) throw new Error("Mismatched checkout");
  if (value.index && value.index.indexedCommit !== value.index.headCommit)
    throw new Error("Stale search index");
  return {
    symbols: value.matches.map(({ symbol }) => symbol),
    filesIndexed: value.coverage.filesIndexed,
    resultLimitReached: value.coverage.resultLimitReached,
  };
}

function workerEnvironment() {
  // T3 Desktop runs the server with Electron's executable, which starts the app without this flag.
  const runtime = NodeProcess.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};
  if (NodeProcess.platform !== "win32") return { ...runtime, PATH: "/usr/bin:/bin" };
  const { SystemRoot, PATH } = NodeProcess.env;
  return { ...runtime, SystemRoot, PATH };
}

export function createSearchWorker(directory: string) {
  let busy = false;
  function* search(projectId: string, checkout: FeatureCheckout, text: string) {
    const { workspaceRoot, worktreePath } = checkout;
    const checkoutPath = NodePath.resolve(worktreePath ?? workspaceRoot);
    const input =
      encodeFrame({ format: 1, project: { projectId, workspaceRoot } }) +
      "\n" +
      encodeFrame({
        id: 1,
        worktreePath,
        input: { projectCode: { operation: "search", text, limit } },
      }) +
      "\n";
    if (Buffer.byteLength(input) > 65_536) return yield* searchFailure("input-size");

    const stdout = yield* Effect.callback<string, "unavailable">((resume) => {
      // Effect can yield before entering the callback. Check and claim the slot in one turn.
      if (busy) return resume(searchFailure("busy"));
      const closed = Promise.withResolvers<void>();
      let result: Effect.Effect<string, "unavailable"> | undefined;
      try {
        const child = NodeChildProcess.execFile(
          NodeProcess.execPath,
          [NodePath.join(directory, "engine.mjs")],
          {
            cwd: directory,
            env: workerEnvironment(),
            windowsHide: true,
            killSignal: "SIGKILL",
            timeout: 25_000,
            encoding: "buffer",
            maxBuffer: 65_536,
          },
          (error, output) => {
            if (error && child.pid === undefined) result = searchFailure("launch");
            else if (error)
              result = searchFailure(error.killed || error.signal ? "killed" : "exit");
            else if (!NodeBuffer.isUtf8(output)) result = searchFailure("invalid-reply");
            else result = Effect.succeed(output.toString("utf8"));
          },
        );
        busy = true;
        // Windows holds engine.node open until the child exits.
        child.once("close", () => {
          busy = false;
          closed.resolve();
          resume(result ?? searchFailure("exit"));
        });
        child.stdin?.on("error", () => child.kill("SIGKILL"));
        child.stdin?.end(input);
        return Effect.promise(() => {
          // execFile uses killSignal for timeouts but aborting its signal can send SIGTERM.
          child.kill("SIGKILL");
          return closed.promise;
        });
      } catch {
        resume(searchFailure("launch"));
      }
    });
    return yield* Effect.try({
      try: () => decodeReply(stdout, checkoutPath),
      catch: (): SearchFailureReason =>
        Option.isSome(reportedUnavailable(stdout)) ? "worker-unavailable" : "invalid-reply",
    }).pipe(Effect.catch(searchFailure));
  }
  return Effect.fn("TraceDecay.search")(search, Effect.withLogSpan("elapsed"));
}
