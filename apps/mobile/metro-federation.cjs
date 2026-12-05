const path = require("node:path");
const { createRequire } = require("node:module");

const expoRequire = createRequire(require.resolve("expo/metro-config"));
const { withExpoSerializers } = expoRequire(
  "@expo/metro-config/build/serializer/withExpoSerializers",
);

const urlPath = (root, file) => `/${path.relative(root, file).split(path.sep).join("/")}`;
const withoutExtension = (file) => file.slice(0, -path.posix.extname(file).length);

function withExpoFederation(config, { entryFile, hostEntryFile }) {
  const entryPath = urlPath(config.server.unstable_serverRoot ?? config.projectRoot, entryFile);
  const hostPath = urlPath(config.projectRoot, hostEntryFile);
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

module.exports = { withExpoFederation };
