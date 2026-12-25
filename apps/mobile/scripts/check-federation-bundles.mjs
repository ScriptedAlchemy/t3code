/* oxlint-disable t3code/no-global-process-runtime -- This standalone build proof selects the compiler for its actual host before any application runtime. */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const mobileRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const workspaceRoot = NodePath.resolve(mobileRoot, "../..");
const platform = process.env.T3CODE_NATIVE_BUILD_PLATFORM ?? "ios";
if (platform !== "ios" && platform !== "android") throw new Error("Expected ios or android.");
const output = process.argv[2]
  ? NodePath.resolve(process.argv[2])
  : NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-native-federation-"));
NodeFS.mkdirSync(output, { recursive: true });
const require = NodeModule.createRequire(new URL("../package.json", import.meta.url));
const nativeRequire = NodeModule.createRequire(require.resolve("react-native/package.json"));
const compilerRoot = NodePath.dirname(nativeRequire.resolve("hermes-compiler/package.json"));
const compilerPlatform = { linux: "linux64-bin", darwin: "osx-bin", win32: "win64-bin" }[
  process.platform
];
if (!compilerPlatform) throw new Error("Unsupported Hermes build host.");
const hermesc = NodePath.join(
  compilerRoot,
  "hermesc",
  compilerPlatform,
  process.platform === "win32" ? "hermesc.exe" : "hermesc",
);
const environment = {
  ...process.env,
  CI: "1",
  EXPO_NO_DOTENV: "1",
  NODE_ENV: "production",
  APP_VARIANT: "development",
  EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS: "",
};
const cli = NodePath.join(mobileRoot, "scripts/federation-cli.cjs");
const run = (file, args, env = environment, cwd = workspaceRoot) =>
  NodeChildProcess.execFileSync(file, args, { cwd, env, stdio: "inherit" });

const selection = NodeChildProcess.execFileSync(
  process.execPath,
  [
    "scripts/fixtures/native-federation/selection.mjs",
    `https://plugins.example/native/${platform}/mf-manifest.json`,
    "development",
    platform,
    "--services",
  ],
  { cwd: workspaceRoot, env: environment, encoding: "utf8" },
);
const { plugins } = JSON.parse(selection);
NodeAssert.equal(plugins.length, 2);
const [consumer, provider] = plugins.map(({ release }) => release);
NodeAssert.equal(consumer.format, 2);
NodeAssert.equal(provider.format, 2);
NodeAssert.deepEqual(consumer.requiredServices[0].token, provider.providedServices[0].token);
NodeAssert.ok(consumer.requiredServices[0].providers.includes(provider.pluginId));

function buildRemote(target, release) {
  const destination = NodePath.join(output, target === "pages" ? "remote" : target);
  run(
    process.execPath,
    [
      cli,
      "bundle-mf-remote",
      "--project-root",
      "scripts/fixtures/native-federation",
      "--platform",
      platform,
      "--dev",
      "false",
      "--reset-cache",
      "--max-workers",
      "2",
      "--output",
      destination,
    ],
    {
      ...environment,
      T3_NATIVE_FIXTURE_TARGET: target,
      EXPO_PUBLIC_T3_NATIVE_FIXTURE_SCOPED: "1",
      EXPO_PUBLIC_T3_NATIVE_FIXTURE_SERVER_READ: "",
      EXPO_PUBLIC_T3_NATIVE_FIXTURE_RELEASE_ID: "v1",
    },
  );
  const remoteRoot = NodePath.join(destination, platform);
  const manifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(remoteRoot, "mf-manifest.json"), "utf8"),
  );
  NodeAssert.equal(manifest.name, release.artifact.container);
  NodeAssert.ok(
    manifest.exposes.some((expose) => expose.name === "native" || expose.path === "./native"),
  );
  for (const entry of NodeFS.readdirSync(remoteRoot, { recursive: true })) {
    if (!entry.endsWith(".bundle")) continue;
    const bundle = NodePath.join(remoteRoot, entry);
    run(hermesc, ["-emit-binary", "-O", "-out", `${bundle}.hbc`, bundle]);
  }
  const remoteCode = NodeFS.readFileSync(
    NodePath.join(remoteRoot, "exposed/native.bundle"),
    "utf8",
  );
  return remoteCode;
}

const remoteCode = buildRemote("pages", consumer);
NodeAssert.ok(remoteCode.includes("Native extension nested bundle resolved"));
NodeAssert.ok(remoteCode.includes("Read scoped note"));
const serviceCode = buildRemote("services", provider);
NodeAssert.ok(serviceCode.includes("A thread scope is required."));
const selectedEnvironment = { ...environment, EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS: selection };
const hostBundle = NodePath.join(output, "selected/main.jsbundle");
run(
  process.execPath,
  [
    cli,
    "bundle-mf-host",
    "--platform",
    platform,
    "--dev",
    "false",
    "--minify",
    "false",
    "--max-workers",
    "2",
    "--bundle-output",
    hostBundle,
    "--assets-dest",
    NodePath.join(output, "selected/assets"),
  ],
  selectedEnvironment,
);
const hostCode = NodeFS.readFileSync(hostBundle, "utf8");
NodeAssert.ok(hostCode.includes("t3_mobile"));
NodeAssert.ok(hostCode.includes("__NATIVE__"));
NodeAssert.ok(
  hostCode.includes(JSON.stringify(selection)),
  "The selected native release configuration must be retained in the production host bundle.",
);
NodeAssert.ok(!hostCode.includes("Native extension nested bundle resolved"));
run(hermesc, ["-emit-binary", "-O", "-out", `${hostBundle}.hbc`, hostBundle]);

const expoCli = require.resolve("expo/bin/cli");
run(
  process.execPath,
  [
    expoCli,
    "export",
    "--platform",
    platform,
    "--output-dir",
    NodePath.join(output, "default"),
    "--max-workers",
    "2",
  ],
  environment,
  mobileRoot,
);
console.log(
  "Native federation proof passed: independent Metro page and service remotes, selected T3 host and default Expo app compiled to Hermes bytecode. Device execution remains a separate check.",
);
console.log(`Artifacts: ${output}`);
