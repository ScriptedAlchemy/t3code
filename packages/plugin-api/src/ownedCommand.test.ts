// oxlint-disable effecttsgo/node-builtin-import -- This test owns and kills real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it, vi } from "vite-plus/test";

import { runOwnedCommand } from "./ownedCommand.ts";

const windows = HostProcess.Platform.defaultValue() === "win32";
const options = { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 30_000, maxBuffer: 4096 };

/** The command holds a socket open, so its close event is the moment the command is gone. */
async function hangingCommand(body: (socketPath: string, args: string[]) => Promise<unknown>) {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-owned-"));
  const socketPath = NodePath.join(directory, "alive.sock");
  const server = NodeNet.createServer();
  const connected = NodeEvents.EventEmitter.once(server, "connection") as Promise<[NodeNet.Socket]>;
  server.listen(socketPath);
  await NodeEvents.EventEmitter.once(server, "listening");
  const hang = `process.on("SIGTERM", () => {});
    process.stdout.on("error", () => {});
    require("node:net").connect(process.argv[1], () => process.stdout.write("x".repeat(2048)));
    setTimeout(() => process.exit(70), 60_000);`;
  try {
    const running = body(socketPath, ["-e", hang, socketPath]);
    const [socket] = await connected;
    socket.on("error", () => {});
    socket.resume();
    return { running, gone: NodeEvents.EventEmitter.once(socket, "close"), directory };
  } finally {
    server.close();
  }
}

it.skipIf(windows)("kills the command when the process that owns it is killed", async () => {
  let owner: NodeChildProcess.ChildProcess | undefined;
  const { gone, directory } = await hangingCommand(async (_socket, args) => {
    const program = `import { runOwnedCommand } from ${JSON.stringify(import.meta.resolve("./ownedCommand.ts"))};
        await runOwnedCommand(process.execPath, ${JSON.stringify(args)}, ${JSON.stringify(options)});`;
    owner = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", program]);
  });
  owner!.kill("SIGKILL");
  await gone;
  await NodeFSP.rm(directory, { recursive: true });
});

it.skipIf(windows)("rejects an abort and a timeout only after the command is gone", async () => {
  const abort = new AbortController();
  const first = await hangingCommand((_socket, args) =>
    runOwnedCommand(process.execPath, args, { ...options, signal: abort.signal }),
  );
  abort.abort();
  await expect(first.running).rejects.toThrow("aborted");
  await first.gone;

  const second = await hangingCommand((_socket, args) =>
    runOwnedCommand(process.execPath, args, { ...options, timeoutMs: 1_500 }),
  );
  await expect(second.running).rejects.toThrow("timed out");
  await second.gone;
  for (const { directory } of [first, second]) await NodeFSP.rm(directory, { recursive: true });
});

it.skipIf(windows)("kills a command that overflows before a slow shell continues", async () => {
  const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
    "node:child_process",
  );
  const { execFile } = childProcess;
  const slow = vi
    .spyOn(childProcess, "execFile")
    .mockImplementation(((
      file: string,
      [flag, script, ...args]: [string, string, ...string[]],
      ...rest: [NodeChildProcess.ExecFileOptions, () => void]
    ) =>
      execFile(
        file,
        [flag, script.replace(/^.*"\$@".*\n/m, "$&/bin/sleep 3\n"), ...args],
        ...rest,
      )) as typeof execFile);
  NodeModule.syncBuiltinESMExports();
  try {
    const { running, gone, directory } = await hangingCommand((_socket, args) =>
      runOwnedCommand(process.execPath, args, { ...options, maxBuffer: 1024 }),
    );
    await expect(running).rejects.toThrow("maxBuffer");
    await gone;
    await NodeFSP.rm(directory, { recursive: true });
  } finally {
    slow.mockRestore();
    NodeModule.syncBuiltinESMExports();
  }
});

it.skipIf(windows)(
  "passes arguments and results through and names a missing executable",
  async () => {
    const args = ["a b", "$HOME", "'quoted'", ""];
    const echo = ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", ...args];
    expect(JSON.parse(await runOwnedCommand(process.execPath, echo, options))).toEqual(args);
    await expect(
      runOwnedCommand(process.execPath, ["-e", "process.exit(3)"], options),
    ).rejects.toMatchObject({ code: 3 });
    await expect(runOwnedCommand("/missing/peekaboo", [], options)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);
