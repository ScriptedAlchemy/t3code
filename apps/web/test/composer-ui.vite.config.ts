import * as NodeURL from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import "vite-plus/test/config";

import webConfig from "../vite.config.ts";

// Opt-in: these checks consume independently built and staged UI artifacts.
export default defineConfig(async (environment) => {
  const host = await (typeof webConfig === "function" ? webConfig(environment) : webConfig);
  return {
    ...host,
    root: NodeURL.fileURLToPath(new URL("..", import.meta.url)),
    optimizeDeps: {
      ...host.optimizeDeps,
      include: [
        ...(host.optimizeDeps?.include ?? []),
        "vite-plus/test/browser",
        "@module-federation/runtime",
      ],
    },
    test: {
      name: "composer-federation",
      include: ["test/composer-ui.browser.test.tsx"],
      setupFiles: ["./test/browserSetup.ts"],
      hookTimeout: 15_000,
      testTimeout: 15_000,
      browser: {
        enabled: true,
        headless: true,
        provider: playwright(
          process.env.T3_FEDERATION_VIDEO === "1"
            ? {
                contextOptions: {
                  recordVideo: {
                    dir: NodeURL.fileURLToPath(new URL("./__videos__/composer", import.meta.url)),
                    size: { width: 1280, height: 900 },
                  },
                },
              }
            : {},
        ),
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
