import { defineConfig } from "vite-plus";
import "vite-plus/test/config";

import composerConfig from "./composer-ui.vite.config.ts";

export default defineConfig(async (environment) => {
  const host = await (typeof composerConfig === "function"
    ? composerConfig(environment)
    : composerConfig);
  return {
    ...host,
    test: {
      ...host.test,
      name: "feature-web-services",
      include: ["test/feature-web-services.browser.test.tsx"],
    },
  };
});
