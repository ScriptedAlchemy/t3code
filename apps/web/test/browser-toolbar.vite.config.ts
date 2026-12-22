import * as NodeURL from "node:url";
import { defineConfig } from "vite-plus";
import "vite-plus/test/config";

import composerConfig from "./composer-ui.vite.config.ts";

export default defineConfig(async (environment) => {
  const host = await (typeof composerConfig === "function"
    ? composerConfig(environment)
    : composerConfig);
  return {
    ...host,
    publicDir: NodeURL.fileURLToPath(
      new URL("../../../examples/plugin-browser-action/dist/federation/web", import.meta.url),
    ),
    test: {
      ...host.test,
      name: "browser-toolbar-federation",
      setupFiles: [...(host.test?.setupFiles ?? []), "./test/browser-toolbar.setup.ts"],
      include: ["test/browser-toolbar.browser.test.tsx"],
    },
  };
});
