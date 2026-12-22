// oxlint-disable effecttsgo/node-builtin-import -- Runs a real server process and answers its reports.
import * as NodeChildProcess from "node:child_process";
import type * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { assert, it } from "@effect/vitest";

const next = <A extends ReadonlyArray<unknown>>(emitter: NodeEvents.EventEmitter, event: string) =>
  new Promise<A>((resolve) => {
    emitter.once(event, (...args) => resolve(args as unknown as A));
  });

const listen = async (server: NodeHttp.Server) => {
  server.listen(0, "127.0.0.1");
  await next(server, "listening");
  return (server.address() as NodeNet.AddressInfo).port;
};

// Whichever process writes the cache holds its own thread until the server answers a request.
// A server that writes the cache itself can never answer; the timeout only ends that deadlock.
const holdCacheWrite = (serverPort: number, reportPort: number) => `
import { spawnSync } from "node:child_process";
import * as NodeModule from "node:module";
const probe = \`
  const answered = await fetch("http://127.0.0.1:${serverPort}/.well-known/t3/environment", {
    signal: AbortSignal.timeout(5000),
  }).then((response) => response.ok, () => false);
  await fetch("http://127.0.0.1:${reportPort}/" + answered);
\`;
const { flushCompileCache } = NodeModule.default;
NodeModule.default.flushCompileCache = () => {
  spawnSync(process.execPath, ["--input-type=module", "-e", probe]);
  flushCompileCache();
};
NodeModule.syncBuiltinESMExports();
`;

it("answers requests while the first start's compile cache is written", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-compile-cache-"));
  const reservation = NodeHttp.createServer();
  const port = await listen(reservation);
  reservation.close();
  await next(reservation, "close");

  const reports = NodeHttp.createServer();
  const report = next<[NodeHttp.IncomingMessage, NodeHttp.ServerResponse]>(reports, "request");
  const hook = NodePath.join(home, "hook.mjs");
  await NodeFSP.writeFile(hook, holdCacheWrite(port, await listen(reports)));

  const server = NodeChildProcess.spawn(
    process.execPath,
    [
      NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url)),
      "serve",
      "--no-browser",
      "--host=127.0.0.1",
      `--port=${port}`,
      `--base-dir=${NodePath.join(home, "t3")}`,
    ],
    {
      cwd: home,
      stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        XDG_CACHE_HOME: NodePath.join(home, "cache"),
        T3CODE_HOME: NodePath.join(home, "t3"),
        CODEX_HOME: NodePath.join(home, "codex"),
        CLAUDE_CONFIG_DIR: NodePath.join(home, "claude"),
        NODE_OPTIONS: `--import ${NodeURL.pathToFileURL(hook).href}`,
      },
    },
  );
  const exited = next(server, "exit");
  try {
    const [request, response] = await Promise.race([
      report,
      exited.then(() => Promise.reject(new Error("The server exited before caching."))),
    ]);
    response.end();
    assert.strictEqual(request.url, "/true");
  } finally {
    server.kill();
    await exited;
    reports.close();
    await NodeFSP.rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
