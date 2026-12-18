// oxlint-disable effecttsgo/node-builtin-import -- Format 1 shares Effect core only. This Node remote owns the native worker and its private staging directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeSea from "node:sea";

import type { FeatureCheckout } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { limit, SymbolLocation } from "./operation.ts";

const resources = [
  ["engine.mjs", 78676, "e39340eba5ed2663a54dc1a3211bdb98fa7b8662f75bb60e915680f5ce0afa78"],
  ["engine.node.gz", 18347416, "01b3300c0e020b90244e16e05371003ddf8b7893afc39e6fcde56d026a584ce1"],
] as const;

const unavailable = () => "unavailable" as const;

// v12 loads a sibling engine.node ahead of its archive. Stage only the verified pair
// so an extra addon in the source directory can never take precedence.
async function stageResources(directory: string, source: string, signal: AbortSignal) {
  for (const [name, size, sha256] of resources) {
    const file = NodePath.join(source, name);
    const info = await NodeFSP.lstat(file);
    if (!info.isFile() || info.size !== size) throw new Error("Unexpected resource size");
    const bytes = await NodeFSP.readFile(file, { signal });
    if (NodeCrypto.hash("sha256", bytes) !== sha256) throw new Error("Unexpected resource digest");
    await NodeFSP.writeFile(NodePath.join(directory, name), bytes, {
      signal,
      flag: "wx",
      mode: 0o400,
    });
  }
}

function configuredSource() {
  const source = NodeProcess.env.T3_TRACEDECAY_V12_DIR;
  if (
    !source ||
    !NodePath.isAbsolute(source) ||
    NodeProcess.platform !== "darwin" ||
    NodeProcess.arch !== "arm64" ||
    NodeSea.isSea()
  )
    return null;
  return source;
}

export const stageWorker = Effect.fn("TraceDecay.stageWorker")(function* () {
  const source = configuredSource();
  if (!source) return yield* Effect.fail(unavailable());
  const directory = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-symbol-search-")),
      catch: unavailable,
    }),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  yield* Effect.tryPromise({
    try: (signal) => stageResources(directory, source, signal),
    catch: unavailable,
  });
  return directory;
});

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
  return {
    symbols: value.matches.map(({ symbol }) => symbol),
    filesIndexed: value.coverage.filesIndexed,
    resultLimitReached: value.coverage.resultLimitReached,
  };
}

export function createSearchWorker(directory: string) {
  let busy = false;
  return Effect.fn("TraceDecay.search")(function* (
    projectId: string,
    checkout: FeatureCheckout,
    text: string,
  ) {
    const { workspaceRoot, worktreePath } = checkout;
    const checkoutPath = NodePath.resolve(worktreePath ?? workspaceRoot);
    if (busy) return yield* Effect.fail(unavailable());
    return yield* Effect.tryPromise({
      try: (signal) =>
        new Promise<string>((resolve, reject) => {
          const child = NodeChildProcess.execFile(
            NodeProcess.execPath,
            [NodePath.join(directory, "engine.mjs")],
            {
              cwd: directory,
              env: { PATH: "/usr/bin:/bin" },
              signal,
              killSignal: "SIGKILL",
              timeout: 25_000,
              maxBuffer: 65_536,
            },
            (error, stdout) => {
              busy = false;
              if (error) reject(error);
              else resolve(stdout);
            },
          );
          busy = true;
          child.stdin?.on("error", () => child.kill("SIGKILL"));
          child.stdin?.end(
            JSON.stringify({ format: 1, project: { projectId, workspaceRoot } }) +
              "\n" +
              JSON.stringify({
                id: 1,
                worktreePath,
                input: { projectCode: { operation: "search", text, limit } },
              }) +
              "\n",
          );
        }),
      catch: unavailable,
    }).pipe(
      Effect.flatMap((stdout) =>
        Effect.try({ try: () => decodeReply(stdout, checkoutPath), catch: unavailable }),
      ),
    );
  });
}
