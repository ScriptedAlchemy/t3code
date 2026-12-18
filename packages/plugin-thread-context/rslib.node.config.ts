import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("node", "t3_thread_context_node", {
  "./feature": "./src/server.ts",
  "./feature-v2": "./src/server-v2.ts",
  "./feature-state-v1": "./src/server-state-v1.ts",
});
