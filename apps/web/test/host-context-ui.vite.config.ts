import * as NodeURL from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import "vite-plus/test/config";

import webConfig from "../vite.config.ts";

// Opt-in: this check consumes an independently built and staged UI artifact.
export default defineConfig(async (environment) => {
  const host = await (typeof webConfig === "function" ? webConfig(environment) : webConfig);
  return {
    ...host,
    root: NodeURL.fileURLToPath(new URL("..", import.meta.url)),
    optimizeDeps: {
      ...host.optimizeDeps,
      // Scan both suites before Chromium starts, rather than reloading during collection.
      entries: ["test/host-context-ui.browser.test.tsx", "test/pr-lens-ui.browser.test.tsx"],
      include: [
        ...(host.optimizeDeps?.include ?? []),
        "vite-plus/test/browser",
        "@module-federation/runtime",
      ],
    },
    test: {
      name: "host-context-federation",
      include: ["test/host-context-ui.browser.test.tsx", "test/pr-lens-ui.browser.test.tsx"],
      setupFiles: ["./test/browserSetup.ts"],
      hookTimeout: 15_000,
      testTimeout: 15_000,
      browser: {
        enabled: true,
        headless: true,
        provider: playwright(),
        instances: [{ browser: "chromium" }],
        screenshotFailures: false,
        commands: {
          resetPointer: async ({ page }) => {
            await page.mouse.move(-1, -1);
          },
        },
      },
    },
  };
});
