import * as NodeURL from "node:url";

import type { RsbuildPlugin } from "@rsbuild/core";
import { pluginTailwindcss } from "@rsbuild/plugin-tailwindcss";
import { tanstackRouter } from "@tanstack/router-plugin/rspack";
import * as Hash from "effect/Hash";
import { sharedTest } from "../../rstack.shared.ts";
import { defineInlineProject } from "rstack/test";

import {
  pluginPdfjsGlobRealPath,
  pluginQueryImports,
  pluginWholeCjkFontsOnly,
} from "./rsbuild/assets";
import { publicEnvDefine } from "./rsbuild/publicEnv";
import { pluginReactCompiler } from "./rsbuild/reactCompiler";
import { browserCommands } from "./test/browserCommands";
import { browserWorkerFixture } from "./test/browserWorkerFixture";
import { realTabFixture } from "./test/realTabFixture";

const root = import.meta.dirname;
const fromWeb = (path: string) => NodeURL.fileURLToPath(new URL(path, import.meta.url));

// Requests under this path never answer, so a test can hold a download open without CDP Fetch
// interception (Fetch.enable can reply before the test frame's requests pass through it).
const pendingResponseFixture = (): RsbuildPlugin => ({
  name: "t3code:test-pending-response",
  setup(api) {
    api.onBeforeStartDevServer(({ server }) => {
      server.middlewares.use("/__test-pending", () => {});
    });
  },
});

export const browserProject = defineInlineProject({
  name: "browser",
  clearMocks: sharedTest.clearMocks,
  root,
  include: ["src/**/*.browser.test.{ts,tsx}"],
  setupFiles: [fromWeb("./test/browserSetup.ts")],
  hookTimeout: 15_000,
  testTimeout: 15_000,
  // Element assertions stop at 5s by default, which first loads of lazy viewers exceed on CI.
  expect: { poll: { timeout: 14_000 } },
  source: { define: publicEnvDefine(false) },
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "~": fromWeb("./src"),
      "@pierre/words/core$": fromWeb("./node_modules/@pierre/words/dist/core.js"),
      "@pierre/words/wasm$": fromWeb("./node_modules/@pierre/words/dist/words.wasm.mjs"),
    },
  },
  plugins: [
    pluginTailwindcss(),
    pluginQueryImports(),
    pluginWholeCjkFontsOnly(),
    pluginPdfjsGlobRealPath(root),
    pluginReactCompiler(),
    realTabFixture(root),
    browserWorkerFixture(root),
    pendingResponseFixture(),
  ],
  tools: {
    swc: { jsc: { transform: { react: { runtime: "automatic" } } } },
    rspack: {
      plugins: [tanstackRouter({ target: "react", autoCodeSplitting: true })],
      resolve: {
        byDependency: { commonjs: { conditionNames: ["require", "import", "..."] } },
      },
      module: {
        parser: { javascript: { worker: ["*audioWorklet.addModule()", "..."] } },
        rules: [
          { test: /\.(?:dmg|heic)$/, resourceQuery: /[?&]url(?:&|$)/, type: "asset/resource" },
        ],
      },
    },
  },
  browser: {
    enabled: true,
    provider: "playwright",
    headless: true,
    instances: [{ browserName: "chromium" }],
    viewport: { width: 414, height: 896 },
    port: 20_000 + ((Hash.string(root) >>> 0) % 4_000),
    strictPort: false,
    screenshotFailures: false,
    commands: browserCommands,
  },
});
