import type { RstestConfig } from "@rstest/core";
import type { RstackConfig } from "rstack";
import * as NodeURL from "node:url";

import { testWorkerLimit } from "./packages/shared/src/testing/workerLimit.ts";

const fromRoot = (path: string) => NodeURL.fileURLToPath(new URL(path, import.meta.url));

export const TEST_EXCLUDE = [
  ".github/scripts/*.test.cjs",
  "**/.repos/**",
  "**/.t3/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/dist-electron/**",
  "**/.{idea,git,cache,output,temp}/**",
];

// Rstest does not pass root test settings down to inline projects, so those spread this.
export const sharedTest = {
  testEnvironment: "node",
  clearMocks: true,
  // Fixture subprocesses must not inherit the outer task runner’s cache policy.
  env: { VP_REMOTE_CACHE: "off", VP_REMOTE_CACHE_URL: "" },
  include: ["**/*.{test,spec,story}.?(c|m)[jt]s?(x)"],
  exclude: TEST_EXCLUDE,
  hookTimeout: 60_000,
  testTimeout: 60_000,
  allowOnly: !process.env.CI,
  // Flaky tests are fixed, not retried.
  retry: 0,
  setupFiles: [
    fromRoot("./packages/shared/src/testing/longTempDir.ts"),
    fromRoot("./packages/shared/src/testing/providerEnv.ts"),
    fromRoot("./packages/shared/src/testing/gitEnv.ts"),
    fromRoot("./packages/shared/src/testing/i18n.ts"),
  ],
  // SWC otherwise drops `export { X }` when the file also declares `type X`.
  tools: { swc: { jsc: { transform: { verbatimModuleSyntax: true } } } },
  resolve: {
    alias: { "~": fromRoot("./apps/web/src") },
  },
} satisfies RstestConfig;

// Every package test config extends this, so a package config never re-registers define.test().
export const sharedConfig: RstackConfig = { test: { ...sharedTest, pool: testWorkerLimit() } };
