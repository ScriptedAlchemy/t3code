import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";

const ios = process.argv.includes("--ios");
const nonce = NodeCrypto.randomUUID();
const remoteLabel = "Federated preview panel";
const nativeResult = Promise.withResolvers();
let witness;
const children = [];
const fixtureRoot = NodeURL.fileURLToPath(new URL(".", import.meta.url));

function fixtureRequire(role) {
  return NodeModule.createRequire(new URL(role + "/package.json", import.meta.url));
}

function checkInstall(role) {
  const require = fixtureRequire(role);
  const installRoot = NodeFS.realpathSync(fixtureRoot) + "/" + role + "/node_modules/";
  for (const specifier of [
    "expo/package.json",
    "react/package.json",
    "react-native/package.json",
    "@module-federation/metro",
    "@module-federation/runtime",
  ]) {
    const resolved = NodeFS.realpathSync(require.resolve(specifier));
    NodeAssert.ok(resolved.startsWith(installRoot), role + " must resolve its own " + specifier);
  }
  console.log("Verified the independent " + role + " install.");
}

function start(role, port) {
  const child = NodeChildProcess.spawn(
    "./node_modules/.bin/expo",
    ["start", "--go", "--localhost", "--port", String(port), "--no-dev", "--max-workers", "2"],
    {
      cwd: new URL(role + "/", import.meta.url),
      env: {
        ...process.env,
        CI: "1",
        EXPO_NO_DOTENV: "1",
        EXPO_NO_TELEMETRY: "1",
        EXPO_OFFLINE: "1",
        EXPO_PUBLIC_T3_PROOF_NONCE: nonce,
      },
      stdio: "inherit",
      detached: true,
    },
  );
  children.push(child);
  return child;
}

async function launchExpoGo() {
  const host = new URL("host/", import.meta.url);
  const require = fixtureRequire("host");
  const {
    AppleDeviceManager,
  } = require("@expo/cli/build/src/start/platforms/ios/AppleDeviceManager");
  const { exp } = require("expo/config").getConfig(NodeURL.fileURLToPath(host));
  const simulator = await AppleDeviceManager.resolveAsync({
    device: { osType: "iOS", udid: process.env.EXPO_PROOF_SIMULATOR_UDID },
  });
  await simulator.ensureExpoGoAsync(exp.sdkVersion);
  // Expo Go reads --initialUrl at launch, avoiding SpringBoard's interactive URL opener in CI.
  NodeChildProcess.execFileSync(
    "xcrun",
    [
      "simctl",
      "launch",
      "--terminate-running-process",
      simulator.identifier,
      simulator.getExpoGoAppId(),
      "--initialUrl",
      "exp://127.0.0.1:8081",
    ],
    { stdio: "inherit" },
  );
}

async function waitForMetro(port, process) {
  for (let n = 0; n < 120; n++) {
    if (process.exitCode !== null || process.signalCode !== null)
      throw Error("Expo exited during startup on port " + port);
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/status", {
        signal: AbortSignal.timeout(2000),
      });
      if ((await response.text()).includes("packager-status:running")) return;
    } catch {}
    await NodeTimersPromises.setTimeout(1000);
  }
  throw Error("Metro failed to start on port " + port);
}

async function bundle(
  port,
  file,
  query = "?platform=ios&dev=false&minify=false&hot=false&lazy=true",
) {
  const response = await fetch("http://127.0.0.1:" + port + "/" + file + query, {
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok) throw Error("Metro bundle failed: " + (await response.text()).slice(0, 2400));
  return response.text();
}

try {
  checkInstall("host");
  checkInstall("remote");
  if (ios) {
    witness = NodeHttp.createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== "/rendered") {
        response.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const bytes of request) {
        body += bytes;
        if (body.length > 1024) {
          response.writeHead(413).end();
          return;
        }
      }
      let message;
      try {
        message = JSON.parse(body);
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (message?.nonce !== nonce || message.label !== remoteLabel) {
        response.writeHead(403).end();
        return;
      }
      response.writeHead(204).end();
      nativeResult.resolve();
    });
    await new Promise((resolve, reject) =>
      witness.once("error", reject).listen(8084, "127.0.0.1", resolve),
    );
  }
  const remote = start("remote", 8082);
  await waitForMetro(8082, remote);
  const manifest = JSON.parse(await bundle(8082, "mf-manifest.json"));
  NodeAssert.equal(manifest.name, "t3_mobile_panel");
  NodeAssert.ok(manifest.exposes.some((item) => item.name === "Panel" && item.path === "./Panel"));
  for (const name of ["react", "react-native"]) {
    NodeAssert.ok(
      manifest.shared.some((item) => item.name === name && item.singleton === true),
      "Remote manifest must share " + name + " as a singleton",
    );
  }
  const entry = await bundle(8082, manifest.metaData.remoteEntry.name, "");
  NodeAssert.ok(entry.includes("t3_mobile_panel"), "Remote bundle is missing its container");
  const sourceMap = entry.match(/^\/\/# sourceMappingURL=(.+)$/m)?.[1];
  NodeAssert.ok(sourceMap, "Remote bundle is missing the Metro source map URL");
  const { searchParams } = new URL(sourceMap);
  NodeAssert.equal(searchParams.get("platform"), "ios", "Bare remote bundle must target iOS");
  NodeAssert.equal(searchParams.get("dev"), "false", "Bare remote bundle must use release mode");
  NodeAssert.ok(entry.includes(remoteLabel), "Remote bundle is missing the nested label");
  NodeAssert.ok(entry.includes(nonce), "Remote bundle is missing this run's layout nonce");
  console.log("Verified the remote manifest, shared dependencies, nested label and layout nonce.");
  const host = start("host", 8081);
  await waitForMetro(8081, host);
  const shell = await bundle(8081, "index.bundle");
  NodeAssert.ok(shell.includes("t3_mobile_host"));
  NodeAssert.ok(!shell.includes(remoteLabel), "Host bundle contains the remote label");
  console.log("Expo built an iOS host bundle and an independent Metro remote.");
  if (ios) {
    await launchExpoGo();
    const timeout = setTimeout(
      () => nativeResult.reject(Error("No remote React Native layout arrived from the simulator.")),
      240_000,
    );
    try {
      await nativeResult.promise;
    } finally {
      clearTimeout(timeout);
    }
    console.log(
      "The iOS simulator rendered the remote with shared React and loaded its nested import.",
    );
  }
} finally {
  witness?.close();
  for (const child of children) {
    if (child.pid)
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
  }
}
