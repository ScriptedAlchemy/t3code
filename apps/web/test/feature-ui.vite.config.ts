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
      name: "feature-federation",
      include: [
        "test/feature-ui.browser.test.tsx",
        "test/feature-layout.browser.test.tsx",
        "test/feature-thread-policy.browser.test.tsx",
        "test/feature-defaults.browser.test.tsx",
        "test/feature-transaction.browser.test.tsx",
        "test/feature-index.browser.test.tsx",
        "test/feature-scoring.browser.test.tsx",
      ],
    },
  };
});
