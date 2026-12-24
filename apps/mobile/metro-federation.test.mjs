import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";

import { describe, expect, it } from "@rstest/core";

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
