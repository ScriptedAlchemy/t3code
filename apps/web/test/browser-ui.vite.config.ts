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
        // Discovered after the first import otherwise; the mid-run reload breaks the suite import.
        "@base-ui/react/collapsible",
        "@pierre/diffs/utils/getFiletypeFromFileName",
        "@pierre/diffs/utils/parsePatchFiles",
        "@pierre/trees",
        "effect/Hash",
        "effect/RcMap",
      ],
      // This ESM-only dependency belongs to shared, not web. Serve it directly instead of
      // discovering it during test collection and reloading the browser.
      exclude: [...(host.optimizeDeps?.exclude ?? []), "get-east-asian-width"],
    },
    test: {
      name: "browser-federation",
      include: ["test/browser-ui.browser.test.tsx"],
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
