// oxlint-disable effecttsgo/node-builtin-import -- Runs a real server process and answers its reports.
import * as NodeChildProcess from "node:child_process";
import type * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { assert, it } from "effect-rstest";

const next = <A extends ReadonlyArray<unknown>>(emitter: NodeEvents.EventEmitter, event: string) =>
  new Promise<A>((resolve) => {
    emitter.once(event, (...args) => resolve(args as unknown as A));
  });

const listen = async (server: NodeHttp.Server) => {
  server.listen(0, "127.0.0.1");
  await next(server, "listening");
  return (server.address() as NodeNet.AddressInfo).port;
};

// Whichever process writes the cache holds its own thread until the server answers a request, then
// waits for the server to kill it, because Node also writes on exit. Any entry found after the
// server quits then came from the server.
// A server that turns the cache on for itself reports that at once, so the test ends and kills it.
const holdCacheWrite = (serverPort: number, reportPort: number) => `
import { spawnSync } from "node:child_process";
import * as NodeModule from "node:module";
// Only the server itself; the processes it starts would inherit the variable otherwise.
if (process.env.T3_TEST_SERVER_PROCESS) {
  delete process.env.T3_TEST_SERVER_PROCESS;
  NodeModule.default.enableCompileCache = () => {
    spawnSync(process.execPath, ["-e", 'fetch("http://127.0.0.1:${reportPort}/server-cached")']);
    return { status: NodeModule.constants.compileCacheStatus.DISABLED };
  };
}
const probe = \`
  const answered = await fetch("http://127.0.0.1:${serverPort}/.well-known/t3/environment", {
    signal: AbortSignal.timeout(5000),
  }).then((response) => response.ok, () => false);
  await fetch("http://127.0.0.1:${reportPort}/" + answered);
\`;
NodeModule.default.flushCompileCache = () => {
  spawnSync(process.execPath, ["--input-type=module", "-e", probe]);
  if (process.argv.includes("__warm-compile-cache")) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  }
};
NodeModule.syncBuiltinESMExports();
`;

const source = (path: string) => NodeURL.fileURLToPath(new URL(path, import.meta.url));

it.each([
  { start: "t3 serve", args: () => [source("./bin.ts"), "serve"] },
  { start: "t3 <folder>", args: (home: string) => [source("./bin.ts"), home] },
  {
    start: "the desktop app without a prepared cache",
    args: (home: string) => [
      "--require",
      source("../../desktop/src/compileCache.ts"),
      NodePath.join(home, "app.asar", "bin.ts"),
      "serve",
    ],
  },
])("$start leaves the first start's compile cache to another process", async ({ args }) => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-compile-cache-"));
  const reservation = NodeHttp.createServer();
  const port = await listen(reservation);
  reservation.close();
  await next(reservation, "close");

  const reports = NodeHttp.createServer();
  const report = next<[NodeHttp.IncomingMessage, NodeHttp.ServerResponse]>(reports, "request");
  const hook = NodePath.join(home, "hook.mjs");
  const cache = NodePath.join(home, "cache");
  await NodeFSP.mkdir(cache);
  await NodeFSP.symlink(source("."), NodePath.join(home, "app.asar"), "junction");
  await NodeFSP.writeFile(hook, holdCacheWrite(port, await listen(reports)));

  const server = NodeChildProcess.spawn(
    process.execPath,
    [
      ...args(home),
      "--no-browser",
      "--host=127.0.0.1",
      `--port=${port}`,
      `--base-dir=${NodePath.join(home, "t3")}`,
    ],
    {
      cwd: home,
      // Leave time for finally to clean up even when the server never reports.
      timeout: 60_000,
      killSignal: "SIGKILL",
      stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        XDG_CACHE_HOME: cache,
        TMPDIR: cache,
        TEMP: cache,
        TMP: cache,
        T3CODE_HOME: NodePath.join(home, "t3"),
        // Plain Node ignores this; the desktop's script uses it to recognise the server.
        ELECTRON_RUN_AS_NODE: "1",
        CODEX_HOME: NodePath.join(home, "codex"),
        CLAUDE_CONFIG_DIR: NodePath.join(home, "claude"),
        NODE_OPTIONS: `--import ${NodeURL.pathToFileURL(hook).href}`,
        T3_TEST_SERVER_PROCESS: "1",
      },
    },
  );
  const exited = next<[number | null, NodeJS.Signals | null]>(server, "exit");
  try {
    const [request, response] = await Promise.race([
      report,
      exited.then(() => Promise.reject(new Error("The server exited before caching."))),
    ]);
    response.end();
    assert.strictEqual(request.url, "/true");
    server.kill();
    assert.deepStrictEqual(
      await exited,
      [0, null],
      "the server must quit by itself; a killed server cannot remove its staging folder",
    );
    // Provider CLIs the server probes may use Node's own default cache in the same temp folder.
    const files = await NodeFSP.readdir(NodePath.join(cache, "t3code"), {
      recursive: true,
      withFileTypes: true,
    });
    const entries = files.filter((file) => file.isFile() && /^[0-9a-f]{8}$/.test(file.name));
    assert.strictEqual(entries.length, 0, "cache entries the server wrote while quitting");
    assert.deepStrictEqual(
      files
        .filter((file) => file.isDirectory() && file.name.startsWith("warm-"))
        .map((file) => NodePath.join(file.parentPath, file.name)),
      [],
    );
  } finally {
    server.kill();
    await exited;
    reports.close();
    await NodeFSP.rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

const cacheScript = (body: string) => `
import * as NodeModule from "node:module";
import * as Cache from ${JSON.stringify(new URL("./cliCompileCache.ts", import.meta.url).href)};
const cli = ${JSON.stringify(new URL("./binMain.ts", import.meta.url).href)};
// The CLI also loads this before it chooses a cache.
const { loadUndici } = await import(${JSON.stringify(new URL("./outboundHttp.ts", import.meta.url).href)});
// TypeScript, and undici's CommonJS files.
const load = () => Promise.all([
  import(${JSON.stringify(new URL("./cli/consoleStdin.ts", import.meta.url).href)}),
  loadUndici(),
]);
${body}
`;

const warmUp = "await Cache.writeServerCompileCache(cli, load);";

const desktopFolder = `
globalThis[Symbol.for("t3code.serverCacheDirectory")] = process.env.XDG_CACHE_HOME + "/server";`;

const otherEntryNames = `
import * as NodeZlib from "node:zlib";
const { crc32 } = NodeZlib.default;
NodeZlib.default.crc32 = (data, value) => (crc32(data, value) ^ 1) >>> 0;
NodeModule.syncBuiltinESMExports();`;

const restrictedCache = `
import fs from "node:fs";
const read = fs.readdirSync;
fs.readdirSync = (folder, ...args) => {
  if (String(folder).startsWith(process.env.XDG_CACHE_HOME)) throw new Error("Access denied");
  return read(folder, ...args);
};
NodeModule.syncBuiltinESMExports();`;

// CI also runs these on Windows, where nothing else shows that Node's entry names are predicted.
it.each([
  {
    name: "the server's own warm-up is trusted",
    steps: [{ args: [source("./bin.ts"), "__warm-compile-cache"], env: {} }],
    warmUpNeeded: "false",
  },
  {
    name: "a warm-up in the desktop's folder is trusted",
    setup: desktopFolder,
    steps: [{ body: warmUp, env: {} }],
    warmUpNeeded: "false",
  },
  {
    name: "a warm-up is not repeated for ever when Node names entries differently",
    setup: otherEntryNames,
    steps: [
      { body: warmUp, env: {} },
      { body: warmUp, env: {} },
    ],
    warmUpNeeded: "false",
  },
  {
    name: "a T3 AppImage's clean-up leaves another install's cache alone",
    steps: [
      { body: warmUp, env: {} },
      { body: "Cache.enableCliCompileCache();", env: { APPIMAGE: "/T3.AppImage" } },
    ],
    warmUpNeeded: "false",
  },
  {
    name: "an unreadable cache stops retrying after two unconfirmed warm-ups",
    setup: restrictedCache,
    steps: [
      { body: "process.exitCode = await Cache.writeServerCompileCache(cli, load);", env: {} },
      {
        body: `
const status = await Cache.writeServerCompileCache(cli, load);
if (status !== Cache.WARM_UP_GAVE_UP) throw new Error("Expected retry limit");`,
        env: {},
      },
    ],
    warmUpNeeded: "false",
  },
  {
    name: "a failed flush preserves concurrent writes and is retried",
    steps: [
      {
        body: `
import * as fs from "node:fs";
import * as path from "node:path";
import { crc32 } from "node:zlib";
const url = ${JSON.stringify(new URL("./cli/consoleStdin.ts", import.meta.url).href)};
const key = crc32(url, crc32(new Uint8Array([1]))).toString(16).padStart(8, "0");
let own, other;
NodeModule.default.flushCompileCache = () => fs.writeFileSync(own, "");
NodeModule.syncBuiltinESMExports();
await Cache.writeServerCompileCache(cli, () => {
  const active = NodeModule.getCompileCacheDir();
  own = path.join(active, key + ".new123");
  const shared = path.join(process.env.XDG_CACHE_HOME, "t3code", "compile-cache", "installs", path.basename(active));
  fs.mkdirSync(shared, { recursive: true });
  other = path.join(shared, key + ".old123");
  fs.writeFileSync(other, "");
  return load();
});
if (fs.existsSync(own) || !fs.existsSync(other)) {
  throw new Error("Warm-up must remove only its own temporary file.");
}`,
        env: {},
      },
    ],
    // Node writes on exit too.
    lost: Infinity,
    warmUpNeeded: "true",
  },
  {
    name: "a cache that lost an entry is written again",
    steps: [{ body: warmUp, env: {} }],
    lost: 1,
    warmUpNeeded: "true",
  },
])("$name, and the next server writes nothing", async (testCase) => {
  const { setup = "", steps, lost = 0, warmUpNeeded } = testCase;
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-compile-cache-"));
  const script = (body: string) => ["--input-type=module", "-e", cacheScript(setup + body)];
  const run = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
    NodeChildProcess.spawnSync(process.execPath, args, {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: home, ...env },
    });
  const entries = async () =>
    (await NodeFSP.readdir(home, { recursive: true }))
      .filter((file) => /[\\/][0-9a-f]{8}$/.test(file))
      .sort();
  try {
    for (const step of steps) {
      const result = run("args" in step ? step.args : script(step.body), step.env);
      assert.strictEqual(result.status, 0, result.stderr);
    }
    for (const entry of (await entries()).slice(0, lost)) {
      await NodeFSP.rm(NodePath.join(home, entry));
    }
    const before = await entries();
    const server = run(
      script(
        "Cache.enableServerCompileCache(cli); await load(); console.log(Cache.compileCacheMarker() !== undefined);",
      ),
    );
    assert.strictEqual(server.stdout.trim(), warmUpNeeded, server.stderr);
    assert.deepStrictEqual(await entries(), before);
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
