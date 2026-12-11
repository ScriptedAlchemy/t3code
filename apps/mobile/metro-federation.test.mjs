import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const { withExpoFederation, withUniwindFederation } = require("./metro-federation.cjs");
const { getDefaultConfig } = require("metro-config");
const { withUniwindConfig } = require("uniwind/metro");
const { transformSync } = require("@babel/core");
const fromExpoPreset = NodeModule.createRequire(require.resolve("babel-preset-expo"));
const fromNativePreset = NodeModule.createRequire(
  fromExpoPreset.resolve("@react-native/babel-preset"),
);
const commonjs = fromNativePreset.resolve("@babel/plugin-transform-modules-commonjs");
const typescript = fromNativePreset.resolve("@babel/plugin-transform-typescript");
const metroRoot = NodePath.dirname(require.resolve("metro/package.json"));
const Server = require(NodePath.join(metroRoot, "src/Server.js")).default;
const HmrServer = require(NodePath.join(metroRoot, "src/HmrServer.js")).default;
const parseBundleOptions = require(
  NodePath.join(metroRoot, "src/lib/parseBundleOptionsFromBundleRequestUrl.js"),
).default;
const splitBundleOptions = require(
  NodePath.join(metroRoot, "src/lib/splitBundleOptions.js"),
).default;
const getGraphId = require(NodePath.join(metroRoot, "src/lib/getGraphId.js")).default;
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

it("resolves native SDK shares from the CommonJS federation bootstrap", () => {
  const { nativeShareKeys } = require("./federation.config.cjs");
  const {
    resolvePackageTargetFromExports,
  } = require("metro-resolver/private/PackageExportsResolve");
  const packageRoot = NodePath.resolve(projectRoot, "../../packages/plugin-api");
  const { exports } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(packageRoot, "package.json"), "utf8"),
  );
  const context = {
    assetExts: new Set(),
    isESMImport: false,
    originModulePath: NodePath.join(tmpDir, "init-host.js"),
    unstable_conditionNames: ["react-native"],
    unstable_conditionsByPlatform: {},
    fileSystemLookup: (filePath) => ({
      exists: NodeFS.existsSync(filePath),
      type: "f",
      realPath: NodeFS.realpathSync(filePath),
    }),
  };
  const hostRequire = NodeModule.createRequire(context.originModulePath);
  for (const name of nativeShareKeys.filter((name) => name.startsWith("@t3tools/plugin-api/"))) {
    const subpath = name.slice("@t3tools/plugin-api/".length);
    for (const platform of ["android", "ios"]) {
      const resolve = (isESMImport) =>
        resolvePackageTargetFromExports(
          { ...context, isESMImport },
          packageRoot,
          NodePath.join(packageRoot, subpath),
          subpath,
          exports,
          platform,
        );
      const imported = resolve(true);
      expect(resolve(false)).toEqual(imported);
      expect(hostRequire.resolve(name)).toBe(imported.filePath);
    }
  }
});

function federatedConfig(virtualModules = new Map()) {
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

it.each(["android", "ios"])(
  "initializes the %s styled native share without sending Uniwind back into its own registry",
  (platform) => {
    const uniwindRoot = NodePath.dirname(require.resolve("uniwind/package.json"));
    const nativeEntry = require.resolve("react-native");
    const styledEntry = NodePath.join(uniwindRoot, "src/components/index.ts");
    const initHost = NodePath.join(tmpDir, "init-host.js");
    const registryPath = NodePath.join(tmpDir, "remote-module-registry.js");
    const virtualModules = new Map();
    const config = withUniwindConfig(getDefaultConfig.getDefaultValues(projectRoot), {
      cssEntryFile: "./global.css",
    });
    const baseResolver = (_context, name) => {
      if (name === "react-native") return { type: "sourceFile", filePath: nativeEntry };
      if (name === "uniwind/components") return { type: "sourceFile", filePath: styledEntry };
      throw new Error(`Unexpected native dependency: ${name}`);
    };
    const federated = {
      ...config,
      resolver: {
        ...config.resolver,
        resolveRequest: createResolveRequest({
          vmManager: {
            registerVirtualModule: (path, generate) => virtualModules.set(path, generate()),
          },
          options: {
            name: "t3_mobile",
            remotes: {},
            shared: { "react-native": { singleton: true, eager: true } },
          },
          hacks: {},
          isRemote: false,
          paths: {
            hostEntry: hostEntryFile,
            originalEntry: entryFile,
            remoteEntry: NodePath.join(tmpDir, "remoteEntry.js"),
            initHost,
            remoteModuleRegistry: registryPath,
            projectDir: projectRoot,
            tmpDir,
          },
          customResolver: config.resolver.resolveRequest,
        }),
      },
    };
    const resolve = withUniwindFederation(federated, config.resolver.resolveRequest).resolver
      .resolveRequest;
    const resolveFrom = (originModulePath, name) =>
      resolve({ originModulePath, resolveRequest: baseResolver }, name, platform).filePath;
    const native = { Platform: { OS: platform }, StyleSheet: {} };
    const modules = new Map();
    const runtime = {
      loadShareSync: () => () => loadModule(resolveFrom(initHost, "react-native")),
    };
    const loadModule = (filename) => {
      if (filename === nativeEntry) return native;
      if (modules.has(filename)) return modules.get(filename).exports;
      const source = virtualModules.get(filename) ?? NodeFS.readFileSync(filename, "utf8");
      const { code } = transformSync(source, {
        configFile: false,
        babelrc: false,
        plugins: [commonjs],
      });
      const module = { exports: {} };
      modules.set(filename, module);
      const evaluate = NodeVM.runInNewContext(
        `(function(require,module,exports){${code}\n})`,
        {},
        { filename },
      );
      evaluate(
        (name) =>
          name === "@module-federation/runtime" ? runtime : loadModule(resolveFrom(filename, name)),
        module,
        module.exports,
      );
      return module.exports;
    };

    expect(resolveFrom(initHost, "react-native")).toBe(styledEntry);
    const registry = loadModule(resolveFrom(initHost, "mf:remote-module-registry"));
    // Execute the pinned registry and actual Uniwind provider: this previously threw before RN startup.
    registry.loadSharedToRegistry("react-native");
    const shared = registry.getModuleFromRegistry("react-native");
    expect(shared.Platform).toBe(native.Platform);
    expect(shared.StyleSheet).toBe(native.StyleSheet);
    const consumer = resolveFrom(NodePath.join(projectRoot, "src/App.tsx"), "react-native");
    expect(consumer).toBe(NodePath.join(tmpDir, "shared/react-native.js"));
    expect(loadModule(consumer)).toBe(shared);
    for (const origin of [
      styledEntry,
      NodePath.join(uniwindRoot, "src/components/native/View.tsx"),
      NodePath.join(projectRoot, "node_modules/uniwind/src/components/index.ts"),
    ]) {
      expect(resolveFrom(origin, "react-native")).toBe(nativeEntry);
    }
    expect(resolveFrom(`${uniwindRoot}-other/index.ts`, "react-native")).toBe(consumer);
  },
);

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

  it.each(["android", "ios"])(
    "registers the %s HMR entry against the HTTP bundle graph even with hot=false",
    async (platform) => {
      const virtualModules = new Map();
      const config = federatedConfig(virtualModules);
      const originalUrl = `http://127.0.0.1:44035/apps/mobile/index.ts.bundle?platform=${platform}&dev=true&hot=false&transform.engine=hermes&x=a%2Fb`;
      const resolveDependency = (originModulePath, dependency, selectedPlatform) =>
        config.resolver.resolveRequest(
          {
            originModulePath,
            resolveRequest: (_context, name) => {
              throw new Error(`Unresolved Metro entry ${name} from ${originModulePath}`);
            },
          },
          dependency.name,
          selectedPlatform,
        );
      const revision = { id: "generated-host-revision", graph: { dependencies: new Map() } };
      let graphId;
      const bundler = {
        getBundler: () => ({ getDependencyGraph: async () => ({ resolveDependency }) }),
        getRevisionByGraphId: (requested) =>
          requested === graphId ? Promise.resolve(revision) : undefined,
        getRevision: () => Promise.resolve(revision),
        updateGraph: async () => ({
          revision,
          delta: { added: new Map(), modified: new Map(), deleted: new Set(), reset: false },
        }),
        getDeltaBundler: () => ({ listen: () => () => {} }),
      };
      const rewrittenUrl = config.server.rewriteRequestUrl(originalUrl);
      const options = splitBundleOptions(
        parseBundleOptions(rewrittenUrl, new Set(config.resolver.platforms)),
      );
      const httpEntry = await Server.prototype._resolveRelativePath.call(
        {
          _config: config,
          _bundler: bundler,
          _resolveWatchFolderPrefix: Server.prototype._resolveWatchFolderPrefix,
          _getServerRootDir: () => serverRoot,
        },
        options.entryFile,
        {
          relativeTo: "server",
          resolverOptions: options.resolverOptions,
          transformOptions: options.transformOptions,
        },
      );
      expect(httpEntry).toBe(hostEntryFile);
      graphId = getGraphId(httpEntry, options.transformOptions, {
        resolverOptions: options.resolverOptions,
        ...options.graphOptions,
        unstable_allowRequireContext: config.transformer.unstable_allowRequireContext,
      });
      const hmr = new HmrServer(bundler, () => 0, config);
      for (const entry of [originalUrl, rewrittenUrl]) {
        virtualModules.clear();
        const messages = [];
        const send = (message) => messages.push(JSON.parse(message));
        const client = await hmr.onClientConnect("ws://127.0.0.1:44035/hot", send);
        try {
          await hmr.onClientMessage(
            client,
            JSON.stringify({ type: "register-entrypoints", entryPoints: [entry] }),
            send,
          );
          expect(messages.map((message) => message.type)).toEqual([
            "update-start",
            "update",
            "update-done",
            "bundle-registered",
          ]);
          expect(client.revisionIds).toEqual([revision.id]);
          expect(virtualModules.get(hostEntryFile)).toContain("import 'mf:init-host'");
        } finally {
          hmr.onClientDisconnect(client);
        }
      }
      expect(() =>
        resolveDependency(`${serverRoot}/.`, { name: "./[metro-project]/unrelated" }, platform),
      ).toThrow("Unresolved Metro entry ./[metro-project]/unrelated");
    },
  );

  it.each(["android", "ios"])(
    "loads external %s artifacts without registering them with the host Expo HMR client",
    async (platform) => {
      const config = federatedConfig();
      const expoRoot = NodePath.dirname(require.resolve("expo/package.json"));
      const loaderPath = require.resolve("expo/src/async-require/loadBundle.ts");
      const hmrPath = require.resolve("expo/src/async-require/hmr.ts");
      const adapterPath = NodePath.join(projectRoot, "src/federation/expoHmrClient.ts");
      const origin = "http://127.0.0.1:38313";
      const hostBundle = `${origin}/apps/mobile/index.ts.bundle?platform=${platform}&hot=false`;
      const remoteContainer = `http://127.0.0.1:41234/t3_native_contract.bundle?platform=${platform}&dev=true`;
      const remoteChunk = `http://127.0.0.1:41234/exposed/native.bundle?x=a%2Fb`;
      const localChunk = `/apps/mobile/async-screen.bundle?platform=${platform}&modulesOnly=true&runModule=false`;
      const loaded = [];
      const registrations = [];
      class HmrTransport {
        constructor(url) {
          expect(url).toBe(`${origin}/hot`);
        }
        on() {}
        enable() {}
        disable() {}
        isEnabled() {
          return false;
        }
        hasPendingUpdates() {
          return false;
        }
        send(value) {
          const message = JSON.parse(value);
          if (message.type === "register-entrypoints") registrations.push(...message.entryPoints);
        }
      }
      const resolveBase = (context, name) => {
        if (!name.startsWith(".")) return { type: "sourceFile", filePath: require.resolve(name) };
        const base = NodePath.resolve(NodePath.dirname(context.originModulePath), name);
        const filePath = [".native.js", ".js", ".native.ts", ".ts", ""]
          .map((extension) => `${base}${extension}`)
          .find((candidate) => NodeFS.existsSync(candidate));
        if (!filePath) throw new Error(`Missing Expo fixture dependency: ${name}`);
        return { type: "sourceFile", filePath };
      };
      const resolveFrom = (originModulePath, name) =>
        config.resolver.resolveRequest(
          { originModulePath, resolveRequest: resolveBase },
          name,
          platform,
        ).filePath;
      const modules = new Map();
      const context = NodeVM.createContext({
        URL,
        process: { env: { NODE_ENV: "development", EXPO_OS: platform } },
      });
      const loadModule = (filename) => {
        if (modules.has(filename)) return modules.get(filename).exports;
        const { code } = transformSync(NodeFS.readFileSync(filename, "utf8"), {
          filename,
          configFile: false,
          babelrc: false,
          plugins: [typescript, commonjs],
        });
        const module = { exports: {} };
        modules.set(filename, module);
        const evaluate = NodeVM.runInContext(
          `(function(require,module,exports){${code}\n})`,
          context,
          { filename },
        );
        evaluate(
          (name) => {
            if (name === "@expo/metro/metro-runtime/modules/HMRClient") return HmrTransport;
            if (name === "pretty-format") return { plugins: {}, default: () => "" };
            if (name === "react-native/unstable-internals-do-not-use")
              return {
                NativeSourceCode: { getConstants: () => ({ scriptURL: hostBundle }) },
              };
            if (name === "./hmrUtils") return { getFullBundlerUrl: () => hostBundle };
            if (filename === loaderPath && name === "./fetchThenEval")
              return {
                fetchThenEvalAsync: async (url) => {
                  loaded.push(url);
                },
              };
            return loadModule(resolveFrom(filename, name));
          },
          module,
          module.exports,
        );
        return module.exports;
      };
      const hmr = loadModule(hmrPath).default;
      hmr.setup(platform, "index.bundle", "127.0.0.1", 38313, false, "http");
      const { loadBundleAsync } = loadModule(loaderPath);
      await loadBundleAsync(remoteContainer);
      await loadBundleAsync(localChunk);
      await loadBundleAsync(remoteChunk);
      expect(loaded).toEqual([remoteContainer, `${origin}${localChunk}`, remoteChunk]);
      expect(registrations).toEqual([hostBundle, `${origin}${localChunk}`]);
      for (const loader of [
        NodePath.join(expoRoot, "src/async-require/loadBundle.ts"),
        NodePath.join(expoRoot, "build/async-require/loadBundle.js"),
      ]) {
        expect(resolveFrom(loader, "./hmr")).toBe(adapterPath);
      }
      expect(resolveFrom(adapterPath, "expo/src/async-require/hmr.ts")).toBe(hmrPath);
      expect(resolveFrom(NodePath.join(expoRoot, "build/async-require/setupHMR.js"), "./hmr")).toBe(
        hmrPath,
      );
    },
  );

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
