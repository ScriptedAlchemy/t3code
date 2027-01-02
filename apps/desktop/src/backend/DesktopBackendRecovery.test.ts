// oxlint-disable effecttsgo/node-builtin-import -- Drive actual subprocesses and their file permissions.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, expect, it } from "effect-rstest";

import { make } from "./DesktopBackendRecovery.ts";
import { recoveryDirectory } from "./DesktopBackendRecoveryDirectory.ts";
import { linuxProcessIdentity } from "./LinuxProcessIdentity.ts";
import { loadMacProcessAuditToken } from "./MacProcessAuditToken.ts";

const loadNative = () =>
  NodeProcess.platform === "darwin"
    ? loadMacProcessAuditToken()
    : Promise.resolve(linuxProcessIdentity);

// On Linux, isolate the rebind from parallel tests taking ephemeral ports on 127.0.0.1.
const childCode = `
  import { createServer } from "node:net";
  process.send("up");
  process.once("message", () => {
    const listener = createServer();
    const host = process.platform === "linux"
      ? [127, 1 + (process.pid >>> 16), (process.pid >>> 8) & 255, process.pid & 255].join(".")
      : "127.0.0.1";
    listener.listen(0, host, () => process.send(listener.address()));
    setTimeout(() => listener.close(), 30_000).unref();
  });
`;

const launcherCode = `
  import { spawn } from "node:child_process";
  import { once } from "node:events";
  import { unlink } from "node:fs/promises";
  const [moduleUrl, appDataDirectory, stateDir, childCode] = process.argv.slice(1);
  const { make } = await import(moduleUrl);
  const recovery = make({
    appDataDirectory,
    stateDir,
    launcherPid: process.pid,
    onRecovery: () => {},
    onError: (operation, error) => { throw new Error(operation, { cause: error }); },
  });
  const backend = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    detached: true,
  });
  // Vite+ file tracking runs children through its loader, which shows as the
  // executable for a moment after "spawn"; the backend's first message comes from node.
  await once(backend, "message");
  const record = await recovery.track(backend.pid);
  if (!record) throw new Error("Backend fixture was not recorded");
  const listening = once(backend, "message");
  backend.send("start");
  const [endpoint] = await listening;
  process.send({ pid: backend.pid, endpoint });
  await once(backend, "exit");
  await unlink(record);
`;

async function spawnTrackedBackend(
  appDataDirectory: string,
  stateDir: string,
  cleanup: AsyncDisposableStack,
  options: { readonly execPath?: string; readonly env?: NodeJS.ProcessEnv } = {},
) {
  const moduleUrl = new URL("./DesktopBackendRecovery.ts", import.meta.url).href;
  const launcher = NodeChildProcess.spawn(
    options.execPath ?? NodeProcess.execPath,
    ["--input-type=module", "-e", launcherCode, moduleUrl, appDataDirectory, stateDir, childCode],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], env: options.env ?? NodeProcess.env },
  );
  const exited = NodeEvents.EventEmitter.once(launcher, "exit");
  const stopLauncher = async () => {
    launcher.kill("SIGKILL");
    await exited;
  };
  cleanup.defer(stopLauncher);
  const backend = await Promise.race([
    NodeEvents.EventEmitter.once(launcher, "message").then(
      ([message]) => message as { pid: number; endpoint: NodeNet.AddressInfo },
    ),
    exited.then(() => {
      throw new Error("Fixture launcher exited before its backend was ready");
    }),
  ]);
  const native = await loadNative();
  const token = native.read(backend.pid);
  assert.isDefined(token);
  cleanup.defer(() => native.signal(token, "SIGKILL"));
  return { ...backend, token, stopLauncher };
}

async function checkPortIsFree({ address, port }: NodeNet.AddressInfo) {
  const listener = NodeNet.createServer();
  listener.listen(port, address);
  try {
    await NodeEvents.EventEmitter.once(listener, "listening");
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}

describe.runIf(NodeProcess.platform === "darwin" || NodeProcess.platform === "linux")(
  "desktop backend recovery",
  () => {
    it("skips the recovery worker only for a missing or empty owner-only directory", async () => {
      await using appData = await NodeFSP.mkdtempDisposable(
        NodePath.join(NodeOS.tmpdir(), "t3-backend-records-"),
      );
      const records = recoveryDirectory(appData.path);
      assert.isTrue(await records.hasNoPendingRecords());
      await NodeFSP.mkdir(records.path, { mode: 0o700 });
      assert.isTrue(await records.hasNoPendingRecords());
      await NodeFSP.chmod(records.path, 0o755);
      assert.isFalse(await records.hasNoPendingRecords());
      await NodeFSP.chmod(records.path, 0o700);
      await NodeFSP.writeFile(NodePath.join(records.path, "pending.partial"), "");
      assert.isFalse(await records.hasNoPendingRecords());
    });

    it("releases a frozen orphan's port and leaves a backend with a live launcher running", async () => {
      await using cleanup = new AsyncDisposableStack();
      const appDataDirectory = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "t3-backend-recovery-"),
      );
      cleanup.defer(() => NodeFSP.rm(appDataDirectory, { recursive: true, force: true }));
      // The first launcher records ownership before the home exists.
      const stateDir = NodePath.join(appDataDirectory, "home", "userdata");
      const orphan = await spawnTrackedBackend(appDataDirectory, stateDir, cleanup);
      await NodeFSP.mkdir(stateDir, { recursive: true });
      const live = await spawnTrackedBackend(appDataDirectory, stateDir, cleanup);
      const native = await loadNative();
      const recovered: number[] = [];
      const errors: unknown[] = [];
      const recovery = make({
        appDataDirectory,
        stateDir,
        launcherPid: NodeProcess.pid,
        onRecovery: (pid) => recovered.push(pid),
        onError: (_, error) => errors.push(error),
      });

      NodeProcess.kill(orphan.pid, "SIGSTOP");
      await orphan.stopLauncher();
      await expect(checkPortIsFree(orphan.endpoint)).rejects.toMatchObject({ code: "EADDRINUSE" });

      // The frozen backend cannot accept this connection. Its reset tells us the kernel
      // has torn down the listener, which can lag behind the process disappearing.
      const probe = NodeNet.createConnection(orphan.endpoint.port, orphan.endpoint.address);
      cleanup.defer(() => {
        probe.destroy();
      });
      await NodeEvents.EventEmitter.once(probe, "connect");
      const disconnected = new Promise<void>((resolve) => {
        probe.once("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "ECONNRESET") errors.push(error);
        });
        probe.once("close", () => resolve());
      });

      const wrongVersion = Buffer.from(live.token, "hex");
      wrongVersion[28] = wrongVersion[28]! ^ 1;
      native.signal(wrongVersion.toString("hex"), "SIGKILL");
      assert.equal(native.read(live.pid), live.token);

      const otherHome = make({
        appDataDirectory,
        stateDir: NodePath.join(stateDir, "other"),
        launcherPid: NodeProcess.pid,
        onRecovery: (pid) => recovered.push(pid),
        onError: (_, error) => errors.push(error),
      });
      await otherHome.recover();
      assert.deepEqual(recovered, []);

      const records = NodePath.join(appDataDirectory, "t3code-backend-recovery");
      for (const name of await NodeFSP.readdir(records))
        await NodeFSP.chmod(NodePath.join(records, name), 0o644);
      await recovery.recover();
      assert.deepEqual(recovered, []);
      assert.equal(native.read(orphan.pid), orphan.token);
      for (const name of await NodeFSP.readdir(records))
        await NodeFSP.chmod(NodePath.join(records, name), 0o600);

      await recovery.recover();
      assert.deepEqual(recovered, [orphan.pid]);
      // A busy machine can take longer to end a killed process than recovery waits for it.
      await expect.poll(() => native.read(orphan.pid), { timeout: 5_000 }).toBeUndefined();
      await disconnected;
      assert.deepEqual(errors, []);
      await checkPortIsFree(orphan.endpoint);
      assert.equal(native.read(live.pid), live.token);
    });
  },
);
