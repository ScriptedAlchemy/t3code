import * as NodeURL from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import "vite-plus/test/config";

// This opt-in check requires the built Grok browser artifact staged in public/federation/grok.
export default defineConfig({
  root: NodeURL.fileURLToPath(new URL("..", import.meta.url)),
  optimizeDeps: {
    include: ["@module-federation/runtime", "effect/Effect", "effect/Schema"],
  },
  test: {
    name: "federation",
    include: ["test/federation.browser.test.ts"],
    testTimeout: 15_000,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
      screenshotFailures: false,
    },
  },
});
