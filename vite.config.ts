// Compatibility boundary for test:cached. Workspace scripts and builds use pnpm and Rstack.
import { remoteCacheUrl } from "./infra/task-cache/src/remoteCache.ts";
import { cachedTestTasks } from "./scripts/lib/cached-tests.ts";

const url = remoteCacheUrl(import.meta.dirname);
export default {
  run: {
    cache: { scripts: false, ...(url ? { remote: { url } } : {}) },
    tasks: cachedTestTasks(process.env.T3_CACHED_TESTS_FILE),
  },
};
