import * as NodeOS from "node:os";

// Rstest starts a worker per core; on 32 cores that uses far more RAM and CPU than 8 workers, and
// agents often test in several worktrees at once. Starting at 16 cores leaves 8-vCPU CI unaffected.
// `--pool.maxWorkers` overrides this.
export const testWorkerLimit = (cores = NodeOS.availableParallelism()) =>
  cores >= 16 ? { maxWorkers: 8 } : {};
