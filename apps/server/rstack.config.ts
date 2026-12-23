import { define } from "rstack";
import { sharedConfig } from "../../rstack.shared.ts";

define.extends([sharedConfig]);

define.test({
  // Parallel sqlite/git/worktree/orchestration tests introduce load-sensitive flakes.
  pool: { maxWorkers: 1 },
  setupFiles: [
    "./src/testUtils/gitConfig.setup.ts",
    "./src/testUtils/managedServiceEnv.setup.ts",
    "./src/testUtils/processProbe.setup.ts",
  ],
  hookTimeout: 120_000,
  testTimeout: 120_000,
  // Preserve runtime re-exports that share a name with a type export.
  tools: { swc: { jsc: { transform: { verbatimModuleSyntax: true } } } },
});
