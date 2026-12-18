import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("scoring-node", "t3_result_scoring_fixture_node", {
  "./scoring": "./src/scoringServer.ts",
});
