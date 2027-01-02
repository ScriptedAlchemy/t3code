import { define } from "rstack";
import { sharedConfig } from "../../rstack.shared.ts";

define.extends([sharedConfig]);

define.test({
  // Parallel sqlite/git/worktree/orchestration tests introduce load-sensitive flakes.
  pool: { maxWorkers: 1 },
  setupFiles: [
    "./src/testUtils/gitConfig.setup.ts",
    "./src/testUtils/managedServiceEnv.setup.ts",
    "./src/testUtils/providerCommits.setup.ts",
    "../../packages/shared/src/testing/processProbe.ts",
  ],
  hookTimeout: 120_000,
  testTimeout: 120_000,
});
