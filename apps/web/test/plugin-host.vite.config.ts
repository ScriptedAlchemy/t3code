import { defineConfig } from "vite-plus";
import "vite-plus/test/config";

import composerConfig from "./composer-ui.vite.config.ts";
import { pluginHostFixture } from "./pluginHostFixture.ts";

// Emits its own plugin fixtures, so nothing has to be built or staged first.
export default defineConfig(async (environment) => {
  const host = await (typeof composerConfig === "function"
    ? composerConfig(environment)
    : composerConfig);
  return {
    ...host,
    plugins: [...(host.plugins ?? []), pluginHostFixture()],
    test: {
      ...host.test,
      name: "plugin-host",
      include: ["test/plugin-host.browser.test.tsx"],
    },
  };
});
