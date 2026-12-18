import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("thread-routing-node", "t3_thread_routing_fixture_node", {
  "./thread-routing": "./src/threadRoutingServer.ts",
});
