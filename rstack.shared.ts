import type { RstackConfig } from "rstack";
import * as NodeURL from "node:url";

const fromRoot = (path: string) => NodeURL.fileURLToPath(new URL(path, import.meta.url));

export const TEST_EXCLUDE = [
  ".github/scripts/*.test.cjs",
  "native/project-memory/kernel.test.mjs",
  "**/pstack/content/**",
  "**/.repos/**",
  "**/.t3/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/dist-electron/**",
  "**/.{idea,git,cache,output,temp}/**",
];

// Every package test config extends this, so a package config never re-registers define.test().
export const sharedConfig: RstackConfig = {
  test: {
    testEnvironment: "node",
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
    resolve: {
      alias: { "~": fromRoot("./apps/web/src") },
    },
  },
};
