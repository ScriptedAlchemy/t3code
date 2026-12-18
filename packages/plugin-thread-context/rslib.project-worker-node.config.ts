import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("project-worker-node", "t3_project_worker_fixture_node", {
  "./project-worker": "./src/projectWorkerServer.ts",
});
