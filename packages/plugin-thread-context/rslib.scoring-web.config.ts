import { webRemote } from "./federation.shared.config.ts";

export default webRemote("scoring-web", "t3_result_scoring_fixture_web", {
  "./scoring": "./src/scoringClient.tsx",
});
