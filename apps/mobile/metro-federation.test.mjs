import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const { withExpoFederation } = require("./metro-federation.cjs");
const { getDefaultConfig } = require("metro-config");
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
const projectRoot = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const serverRoot = NodePath.resolve(projectRoot, "../..");
const tmpDir = NodePath.join(projectRoot, "node_modules/.mf-metro");
const entryFile = NodePath.join(projectRoot, "index.ts");
const hostEntryFile = NodePath.join(tmpDir, "index.js");

function federatedConfig() {
  const config = getDefaultConfig.getDefaultValues(projectRoot);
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
    const config = federatedConfig();
    const virtualModules = new Map();
    const resolve = createResolveRequest({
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
    for (const platform of ["android", "ios"]) {
      const query = `?platform=${platform}&dev=true&hot=false&transform.engine=hermes&transform.bytecode=1`;
      const rewritten = config.server.rewriteRequestUrl(`/apps/mobile/index.ts.bundle${query}`);
      expect(rewritten).toBe(`/[metro-project]/node_modules/.mf-metro/index.bundle${query}`);
      const entry = `.${new URL(rewritten, "http://metro.test").pathname.replace(/\.bundle$/, "")}`;
      const resolved = Server.prototype._resolveWatchFolderPrefix.call({ _config: config }, entry);
      expect(resolved.rootDir).toBe(NodePath.resolve(projectRoot));
      expect(
        resolve(
          {
            originModulePath: NodePath.join(resolved.rootDir, "."),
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

  it("preserves absolute origins, source maps, and unrelated federation chunk requests", () => {
    const { rewriteRequestUrl } = federatedConfig().server;
    const query = "?platform=ios&dev=true&x=a%2Fb%26c";
    expect(rewriteRequestUrl(`http://127.0.0.1:1234/apps/mobile/index.ts.map${query}`)).toBe(
      `http://127.0.0.1:1234/[metro-project]/node_modules/.mf-metro/index.map${query}`,
    );
    for (const path of ["/apps/mobile/src/App.bundle", "/assets/icon.png", "/json/list"]) {
      expect(rewriteRequestUrl(`${path}${query}`)).toBe(`${path}${query}`);
    }
  });

  it.each([true, false])("keeps Expo public environment serialization for dev=%s", async (dev) => {
    const selection = JSON.stringify({ plugins: ["example/native-notes"] });
    vi.stubEnv("EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS", selection);
    vi.stubEnv("EXPO_PUBLIC_T3_BEHAVIOR_PROBE", "1");
    vi.stubEnv("T3_PRIVATE_SERIALIZER_TEST", "private-value-must-stay-on-host");
    try {
      const config = federatedConfig();
      const code = await config.serializer.customSerializer(
        entryFile,
        [
          {
            path: "__prelude__",
            dependencies: new Map(),
            output: [
              {
                type: "js/script/virtual",
                data: {
                  code: 'var process={env:{NODE_ENV:"development"}};',
                  lineCount: 1,
                  map: [],
                },
              },
            ],
          },
        ],
        { dependencies: new Map(), transformOptions: { dev, platform: "android" } },
        {
          dev,
          runModule: true,
          modulesOnly: false,
          runBeforeMainModule: [],
          createModuleId: () => 0,
          processModuleFilter: () => true,
          projectRoot,
          serverRoot,
        },
      );
      const context = NodeVM.createContext({});
      NodeVM.runInContext(code, context);
      expect(context.__EARLY_SHARED__).toEqual(["react", "react-native"]);
      expect(context.process.env.EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS).toBe(
        dev ? selection : undefined,
      );
      expect(context.process.env.EXPO_PUBLIC_T3_BEHAVIOR_PROBE).toBe(dev ? "1" : undefined);
      expect(code).not.toContain("private-value-must-stay-on-host");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
