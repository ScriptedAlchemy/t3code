import { webRemote } from "./federation.shared.config.ts";

export default webRemote("thread-policy-web", "t3_thread_policy_fixture_web", {
  "./thread-policy": "./src/threadPolicyClient.tsx",
});
