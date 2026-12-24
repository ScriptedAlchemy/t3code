import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";

import { afterAll, beforeAll, describe, expect, it } from "@rstest/core";

const require = NodeModule.createRequire(import.meta.url);
const { withExpoFederation } = require("./metro-federation.cjs");
const { getDefaultConfig } = require("metro-config");
const { transformSync } = require("@babel/core");
const metroRoot = NodePath.dirname(require.resolve("metro/package.json"));
const Server = require(NodePath.join(metroRoot, "src/Server.js")).default;
const federationDist = NodePath.dirname(require.resolve("@module-federation/metro"));
const { createRewriteRequest } = require(
  NodePath.join(federationDist, "plugin/rewrite-request.js"),
);
const { createResolveRequest } = require(NodePath.join(federationDist, "plugin/resolver.js"));
const { getModuleFederationSerializer } = require(
  NodePath.join(federationDist, "plugin/serializer.js"),
);
const projectRoot = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const serverRoot = NodePath.resolve(projectRoot, "../..");
const tmpDir = NodePath.join(projectRoot, "node_modules/.mf-metro");
const entryFile = NodePath.join(projectRoot, "index.ts");
const hostEntryFile = NodePath.join(tmpDir, "index.js");

function federatedConfig(virtualModules) {
  const config = getDefaultConfig.getDefaultValues(projectRoot);
  config.resolver.resolveRequest = createResolveRequest({
    vmManager: {
      registerVirtualModule: (path, generate) => virtualModules.set(path, generate()),
    },
    options: { name: "t3_mobile", remotes: {}, shared: {} },
    hacks: {},
    isRemote: false,
    paths: {
      hostEntry: hostEntryFile,
      originalEntry: NodePath.join(projectRoot, "index.js"),
      remoteEntry: NodePath.join(tmpDir, "remoteEntry.js"),
      projectDir: projectRoot,
      tmpDir,
    },
  });
  config.server.unstable_serverRoot = serverRoot;
  config.server.rewriteRequestUrl = createRewriteRequest({
    config: { ...config, server: { ...config.server } },
    originalEntryFilename: "index.js",
    remoteEntryFilename: "remoteEntry.js",
    manifestPath: NodePath.join(tmpDir, "mf-manifest.json"),
    tmpDirPath: tmpDir,
  });
  config.serializer.customSerializer = getModuleFederationSerializer(
    { name: "t3_mobile", remotes: {}, shared: {} },
    false,
  );
  return withExpoFederation(config, { entryFile, hostEntryFile });
}

describe("Expo federation development bundles", () => {
  it("routes the Expo workspace entry through the real federation host resolver", () => {
    const virtualModules = new Map();
    const config = federatedConfig(virtualModules);
    const resolve = config.resolver.resolveRequest;
    for (const platform of ["android", "ios"]) {
      const query = `?platform=${platform}&dev=true&hot=false&transform.engine=hermes&transform.bytecode=1`;
      const rewritten = config.server.rewriteRequestUrl(`/apps/mobile/index.ts.bundle${query}`);
      expect(rewritten).toBe(`/[metro-project]/node_modules/.mf-metro/index.bundle${query}`);
      const entry = `.${new URL(rewritten, "http://metro.test").pathname.replace(/\.bundle$/, "")}`;
      const resolved = Server.prototype._resolveWatchFolderPrefix.call({ _config: config }, entry);
      expect(resolved.rootDir).toBe(projectRoot);
      expect(
        resolve(
          {
            // Metro passes a literal trailing dot. path.join would strip it and change the parent.
            originModulePath: `${resolved.rootDir}/.`,
            resolveRequest: () => {
              throw new Error("The federation host was bypassed.");
            },
          },
          resolved.filePath,
          platform,
        ),
      ).toEqual({ type: "sourceFile", filePath: hostEntryFile });
      expect(virtualModules.get(hostEntryFile)).toContain("import 'mf:init-host'");
      expect(virtualModules.get(hostEntryFile)).toContain("import 'mf:async-require'");
    }
  });
});

const metroRequire = NodeModule.createRequire(require.resolve("@module-federation/metro"));
const nativeLoaders = [
  require.resolve("expo/package.json"),
  metroRequire.resolve("@expo/metro-runtime/package.json"),
].map((packageFile) =>
  NodeURL.fileURLToPath(
    new URL("./src/async-require/fetchThenEvalJs.ts", NodeURL.pathToFileURL(packageFile)),
  ),
);
const plugin = require.resolve("./babel-native-federation.cjs");

describe("native Hermes federation compatibility", () => {
  it.each(nativeLoaders)(
    "preserves the host development mode in the pinned loader: %s",
    async (filename) => {
      const source = NodeFS.readFileSync(filename, "utf8");
      expect(source).toContain("return eval(body)");
      const compiled = transformSync(NodeModule.stripTypeScriptTypes(source), {
        filename,
        configFile: false,
        babelrc: false,
        plugins: [
          plugin,
          () => ({
            visitor: {
              ImportDeclaration(path) {
                path.remove();
              },
              ExportNamedDeclaration(path) {
                path.replaceWith(path.node.declaration);
              },
            },
          }),
        ],
      }).code;
      for (const development of [true, false]) {
        const prelude = `var __DEV__=${!development}, __METRO_GLOBAL_PREFIX__="remote";`;
        let body = `${prelude} globalThis.remoteRegistered=true; 42;`;
        const context = NodeVM.createContext({
          __DEV__: development,
          fetchAsync: async () => ({ body, status: 200 }),
        });
        // Hermes eval uses the global scope, including when called directly from a function.
        context.eval = (source) => NodeVM.runInContext(source, context);
        const evaluate = NodeVM.runInContext(`${compiled}; fetchThenEvalAsync`, context);
        await expect(evaluate("http://remote/container.bundle")).resolves.toBe(42);
        expect(context.remoteRegistered).toBe(true);
        expect(context.__METRO_GLOBAL_PREFIX__).toBe("remote");
        expect(context.__DEV__).toBe(development);
        body = `${prelude} throw new Error("Remote evaluation failed");`;
        await expect(evaluate("http://remote/container.bundle")).rejects.toThrow(
          "Remote evaluation failed",
        );
        expect(context.__DEV__).toBe(development);
      }
    },
  );
});

const runtimeCoreLoader = NodePath.join(
  NodePath.dirname(
    NodeModule.createRequire(require.resolve("@module-federation/runtime")).resolve(
      "@module-federation/runtime-core",
    ),
  ),
  "utils/load.cjs",
);
const runtimeVersionKey = "EXPO_PUBLIC_T3CODE_NATIVE_RUNTIME_VERSION";
const releaseEntry = "https://plugins.example/native/mf-manifest.json";

describe("selected host bundle command", () => {
  let directory;
  beforeAll(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-federation-cli-"));
    // Stands in for Metro: emits the loader and inlines the public environment, after the
    // adapter's own environment reset.
    NodeFS.writeFileSync(
      NodePath.join(directory, "metro.cjs"),
      `const fs = require("node:fs");
const Module = require("node:module");
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request !== "@module-federation/metro/commands") return load.call(this, request, ...rest);
  return {
    async bundleFederatedHost(_argv, { root }, { bundleOutput }) {
      require(${JSON.stringify(NodePath.join(federationDist, "commands/utils/expo.js"))}).loadExpoEnv(root, false);
      const inlined = process.env.TEST_INLINED.split(",").map((key) => process.env[key] ?? null);
      fs.writeFileSync(
        bundleOutput,
        fs.readFileSync(process.env.TEST_LOADER, "utf8") +
          "\\nglobalThis.inlined = " + JSON.stringify(inlined) + ";",
      );
    },
  };
};
`,
    );
    NodeFS.writeFileSync(
      NodePath.join(directory, "transformed.cjs"),
      transformSync(NodeFS.readFileSync(runtimeCoreLoader, "utf8"), {
        filename: runtimeCoreLoader,
        configFile: false,
        babelrc: false,
        plugins: [plugin],
      }).code,
    );
  });
  afterAll(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

  const bundleHost = (name, { loader, policy = "fingerprint", inlined }) => {
    const bundle = NodePath.join(directory, `${name}.jsbundle`);
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "--require",
        NodePath.join(directory, "metro.cjs"),
        NodePath.join(projectRoot, "scripts/federation-cli.cjs"),
        "bundle-mf-host",
        "--platform",
        "ios",
        "--dev",
        "false",
        "--bundle-output",
        bundle,
        "--check-bytecode",
      ],
      {
        cwd: projectRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          EXPO_NO_DOTENV: "1",
          MOBILE_VERSION_POLICY: policy,
          EXPO_UPDATES_FINGERPRINT_OVERRIDE: "host-fingerprint",
          [runtimeVersionKey]: "inherited-version",
          EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS: JSON.stringify({
            format: 1,
            plugins: [
              {
                enabled: true,
                release: { pluginId: "example/notes", artifact: { entry: releaseEntry } },
              },
            ],
          }),
          TEST_LOADER: loader ?? NodePath.join(directory, "transformed.cjs"),
          TEST_INLINED: (inlined ?? [runtimeVersionKey, "EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS"]).join(
            ",",
          ),
        },
      },
    );
    return { ...result, code: NodeFS.readFileSync(bundle, "utf8") };
  };

  it("compiles the transformed runtime loader and embeds the host's own runtime version", () => {
    const fingerprint = bundleHost("fingerprint", {});
    expect(fingerprint.status, fingerprint.stderr).toBe(0);
    expect(fingerprint.stdout).toContain("compiled to Hermes bytecode");
    expect(fingerprint.code).toContain('inlined = ["host-fingerprint",');

    const appVersion = bundleHost("app-version", { policy: "appVersion" });
    expect(appVersion.status, appVersion.stderr).toBe(0);
    expect(appVersion.code).toContain("inlined = [null,");
  });

  it("refuses a host Hermes cannot parse or one missing its version or selection", () => {
    const untransformed = bundleHost("untransformed", { loader: runtimeCoreLoader });
    expect(untransformed.status).toBe(1);
    expect(untransformed.stderr).toMatch(/error: Invalid expression encountered\s+else import\(/);

    const unstamped = bundleHost("unstamped", { inlined: ["EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS"] });
    expect(unstamped.status).toBe(1);
    expect(unstamped.stderr).toContain("missing its embedded runtime version host-fingerprint");

    const unselected = bundleHost("unselected", { inlined: [runtimeVersionKey] });
    expect(unselected.status).toBe(1);
    expect(unselected.stderr).toContain("missing the selected release example/notes");
  });
});
