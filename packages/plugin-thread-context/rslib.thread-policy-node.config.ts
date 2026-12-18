import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("thread-policy-node", "t3_thread_policy_fixture_node", {
  "./thread-policy": "./src/threadPolicyServer.ts",
});
