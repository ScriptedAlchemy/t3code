import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("context-policy-node", "t3_context_policy_fixture_node", {
  "./context-policy": "./src/contextPolicyServer.ts",
});
