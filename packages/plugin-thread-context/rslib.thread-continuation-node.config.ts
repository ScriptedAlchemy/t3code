import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("thread-continuation-node", "t3_thread_continuation_fixture_node", {
  "./thread-continuation": "./src/threadContinuationServer.ts",
});
