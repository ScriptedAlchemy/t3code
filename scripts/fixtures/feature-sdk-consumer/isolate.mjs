// Fails any module resolution outside the extracted SDK and this consumer, including
// developer checkouts and global installs. Workers inherit it through --import.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const roots = JSON.parse(process.env.FEATURE_SDK_ALLOWED_ROOTS ?? "[]").map(
  (root) => NodeFS.realpathSync(root) + NodePath.sep,
);
NodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (result.url.startsWith("file:")) {
      const file = NodeFS.realpathSync(NodeURL.fileURLToPath(result.url));
      if (!roots.some((root) => file.startsWith(root)))
        throw new Error(`Resolved ${specifier} outside the SDK: ${file}`);
    }
    return result;
  },
});
