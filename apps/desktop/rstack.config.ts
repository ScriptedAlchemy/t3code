import type { RstestConfig } from "@rstest/core";
import { define } from "rstack";
import { defineInlineProject } from "rstack/test";
import { sharedConfig, sharedTest } from "../../rstack.shared.ts";

const domTests = ["src/preview/PickPreload.test.ts"];
const shared = {
  // The Windows lane runs workspace suites concurrently; filesystem-heavy
  // desktop integration tests can exceed the default timeout there.
  testTimeout: 15_000,
  clearMocks: sharedTest.clearMocks,
  tools: {
    ...sharedTest.tools,
    // The app's Rslib build embeds `?raw` files; Rsbuild's rule covers only its known asset types.
    bundlerChain: (chain) => {
      chain.module
        .rule("test-raw")
        .resourceQuery(/^\?raw$/)
        .type("asset/source");
    },
  },
} satisfies RstestConfig;

define.extends([sharedConfig]);
define.test({
  ...shared,
  projects: [
    defineInlineProject({
      ...shared,
      name: "desktop",
      // `require("electron")` downloads a missing binary, so concurrent workers race to extract it
      // into the same dist/. Only this project installs it: Rstest runs each project's globalSetup.
      globalSetup: ["./scripts/ensure-electron-runtime.mjs"],
      output: {
        // @clerk/electron imports electron by name and electron-updater requires it natively;
        // bundle them so rs.mock("electron") and the hoisted require.cache stub reach them.
        bundleDependencies: [/^@clerk\/electron/, "electron-updater"],
        // Unmocked, electron resolves to its binary path; a commonjs external keeps the stub's members.
        externals: { electron: "commonjs electron" },
      },
      include: ["**/*.{test,spec}.?(c|m)[jt]s?(x)", "../../native/kde-snap-shot/src/*.test.ts"],
      exclude: ["**/node_modules/**", ...domTests],
      setupFiles: [
        "../../packages/shared/src/testing/longTempDir.ts",
        "../../packages/shared/src/testing/providerEnv.ts",
        "../../packages/shared/src/testing/gitEnv.ts",
        "../../packages/shared/src/testing/processProbe.ts",
      ],
    }),
    defineInlineProject({
      ...shared,
      name: "desktop-dom",
      include: domTests,
      // Guest preloads run in the page; these tests drive them against a DOM.
      testEnvironment: "jsdom",
      setupFiles: [
        "../../packages/shared/src/testing/providerEnv.ts",
        "../../packages/shared/src/testing/gitEnv.ts",
      ],
    }),
  ],
});
