const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const expoRequire = createRequire(require.resolve("expo/metro-config"));
const { withExpoSerializers } = expoRequire(
  "@expo/metro-config/build/serializer/withExpoSerializers",
);

const urlPath = (root, file) => `/${path.relative(root, file).split(path.sep).join("/")}`;
const withoutExtension = (file) => file.slice(0, -path.posix.extname(file).length);

function withUniwindFederation(config, styledResolver) {
  const uniwindPrefix = `${path.dirname(fs.realpathSync(require.resolve("uniwind/package.json")))}${path.sep}`;
  const isUniwindOrigin = (origin) => {
    if (origin.startsWith(uniwindPrefix)) return true;
    if (!origin.includes(`${path.sep}node_modules${path.sep}uniwind${path.sep}`)) return false;
    try {
      return fs.realpathSync(origin).startsWith(uniwindPrefix);
    } catch {
      return false;
    }
  };
  const resolve = config.resolver.resolveRequest;
  return {
    ...config,
    resolver: {
      ...config.resolver,
      resolveRequest(context, moduleName, platform) {
        // The shared provider is Uniwind's wrapper. Its implementation must read the underlying RN,
        // not re-enter its own shared registry before that provider has finished initializing.
        if (moduleName === "react-native" && isUniwindOrigin(context.originModulePath))
          return styledResolver(context, moduleName, platform);
        return resolve(context, moduleName, platform);
      },
    },
  };
}

function withExpoFederation(config, { entryFile, hostEntryFile }) {
  const entryPath = urlPath(config.server.unstable_serverRoot ?? config.projectRoot, entryFile);
  const hostPath = urlPath(config.projectRoot, hostEntryFile);
  const hostAliases = new Map(
    [hostPath, withoutExtension(hostPath)].map((entry) => [
      `./[metro-project]${entry}`,
      `.${entry}`,
    ]),
  );
  const expoRoot = path.dirname(require.resolve("expo/package.json"));
  const expoBundleLoaders = new Set([
    path.join(expoRoot, "src/async-require/loadBundle.ts"),
    path.join(expoRoot, "build/async-require/loadBundle.js"),
  ]);
  const expoHmrClient = require.resolve("./src/federation/expoHmrClient.ts");
  const resolve = config.resolver.resolveRequest;
  config.resolver = {
    ...config.resolver,
    resolveRequest(context, moduleName, platform) {
      // Expo's loader uses its own HMR client, bypassing MF's patch of React Native's client.
      if (moduleName === "./hmr" && expoBundleLoaders.has(context.originModulePath))
        return { type: "sourceFile", filePath: expoHmrClient };
      // HTTP decodes [metro-project] before resolution, but HMR passes it through from serverRoot.
      // Resolve the exact host alias from the actual origin so both register the same virtual graph.
      const hostAlias = hostAliases.get(moduleName);
      if (hostAlias !== undefined)
        return resolve(
          context,
          `.${urlPath(path.dirname(context.originModulePath), path.resolve(config.projectRoot, hostAlias))}`,
          platform,
        );
      return resolve(context, moduleName, platform);
    },
  };
  const entries = new Set([
    entryPath,
    withoutExtension(entryPath),
    hostPath,
    withoutExtension(hostPath),
  ]);
  const rewrite = config.server.rewriteRequestUrl;
  config.server = {
    ...config.server,
    rewriteRequestUrl(url) {
      const rewritten = rewrite?.(url) ?? url;
      const parsed = new URL(rewritten, "http://metro.invalid");
      const extension = path.posix.extname(parsed.pathname);
      if (
        ![".bundle", ".map"].includes(extension) ||
        !entries.has(withoutExtension(parsed.pathname))
      )
        return rewritten;
      // Expo addresses the workspace; MF resolves its generated entry relative to the app project.
      parsed.pathname = `/[metro-project]${withoutExtension(hostPath)}${extension}`;
      return rewritten.startsWith("/")
        ? `${parsed.pathname}${parsed.search}${parsed.hash}`
        : parsed.toString();
    },
  };
  // MF replaces Expo's serializer, including the dev-only public environment prelude.
  return withExpoSerializers(config);
}

module.exports = { withExpoFederation, withUniwindFederation };
