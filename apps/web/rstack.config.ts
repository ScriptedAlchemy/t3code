import type { RsbuildPlugin } from "@rsbuild/core";
import * as NodeURL from "node:url";
import { pluginReact } from "@rsbuild/plugin-react";
import { define } from "rstack";
import { defineInlineProject } from "rstack/test";
import { sharedTest, TEST_EXCLUDE } from "../../rstack.shared.ts";
import { pluginQueryImports } from "./rsbuild/assets.ts";
import { publicEnvDefine } from "./rsbuild/publicEnv.ts";
// Vite's `?raw` and `?inline` work on any file; Rsbuild's cover only its known asset types.
function pluginViteQueryImports(): RsbuildPlugin {
  return {
    name: "t3code:test-vite-query-imports",
    setup(api) {
      api.modifyBundlerChain((chain) => {
        chain.module
          .rule("test-raw")
          .resourceQuery(/[?&]raw(?:&|=|$)/)
          .type("asset/source");
        chain.module
          .rule("test-inline")
          .exclude.add(/\.wasm$/)
          .end()
          .resourceQuery(/[?&]inline(?:&|=|$)/)
          .type("asset/inline");
        chain.module
          .rule("test-wasm-query")
          .test(/\.wasm$/)
          .resourceQuery(/[?&](?:inline|url)(?:&|=|$)/)
          .type("javascript/auto")
          .use("wasm-query")
          .loader(NodeURL.fileURLToPath(new URL("./test/wasmQueryLoader.mjs", import.meta.url)));
      });
    },
  };
}

// Vitest's `define` of `import.meta.env.*` stayed overridable by `stubEnv`; Rstest reads them from
// the environment, so a build-time define would pin each value.
const publicEnv = Object.fromEntries(
  Object.entries(publicEnvDefine(false)).map(([key, value]) => [
    key.replace("import.meta.env.", ""),
    String(JSON.parse(value)),
  ]),
);

const unitProject = defineInlineProject({
  name: "unit",
  extends: {},
  testEnvironment: "node",
  env: { ...sharedTest.env, ...publicEnv },
  retry: sharedTest.retry,
  include: ["src/**/*.test.{ts,tsx}"],
  exclude: [...TEST_EXCLUDE, "src/**/*.browser.test.{ts,tsx}"],
  hookTimeout: 15_000,
  testTimeout: 15_000,
  setupFiles: [
    "./test/i18n.ts",
    "../../packages/shared/src/testing/longTempDir.ts",
    "../../packages/shared/src/testing/providerEnv.ts",
    "../../packages/shared/src/testing/gitEnv.ts",
  ],
  plugins: [pluginReact(), pluginQueryImports(), pluginViteQueryImports()],
  // Node would load these as-is: a `?url` import and a stylesheet.
  output: { bundleDependencies: ["heic-to", "@fontsource-variable/inter"] },
  resolve: { alias: { "gt-react$": "gt-react/testing" } },
});

define.test({
  projects: [
    unitProject,
    // The browser project exported by ./rstack.browser.ts joins this list.
  ],
});
