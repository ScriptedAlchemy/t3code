import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

const projectRoot = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const require = NodeModule.createRequire(import.meta.url);
const { nativeShareKeys } = require("./federation.config.cjs");
const { resolvePackageTargetFromExports } = require("metro-resolver/private/PackageExportsResolve");
const packageRoot = NodePath.resolve(projectRoot, "../../packages/plugin-api");
const { exports } = JSON.parse(
  NodeFS.readFileSync(NodePath.join(packageRoot, "package.json"), "utf8"),
);

// The federation bootstrap loads shares with `require`, while the app and remotes import them. Both
// must reach one module, or a provider's errors and codecs stop matching the host's.
it.each(nativeShareKeys.filter((key) => key.startsWith("@t3tools/plugin-api/")))(
  "resolves the shared %s to one module from the bootstrap and the app",
  (name) => {
    const subpath = name.slice("@t3tools/plugin-api/".length);
    const resolve = (isESMImport, platform) =>
      resolvePackageTargetFromExports(
        {
          assetExts: new Set(),
          isESMImport,
          originModulePath: NodePath.join(projectRoot, "node_modules/.mf-metro/init-host.js"),
          unstable_conditionNames: ["react-native"],
          unstable_conditionsByPlatform: {},
          fileSystemLookup: (filePath) => ({
            exists: NodeFS.existsSync(filePath),
            type: "f",
            realPath: NodeFS.realpathSync(filePath),
          }),
        },
        packageRoot,
        NodePath.join(packageRoot, subpath),
        subpath,
        exports,
        platform,
      );
    for (const platform of ["android", "ios"])
      expect(resolve(false, platform)).toEqual(resolve(true, platform));
  },
);
