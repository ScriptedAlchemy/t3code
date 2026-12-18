import { webRemote } from "./federation.shared.config.ts";

export default webRemote("web", "t3_thread_context_web", {
  "./ui": "./src/client.tsx",
  "./ui-state-v1": "./src/client-state-v1.tsx",
  "./context-codec": "./src/contextCodecClient.tsx",
  "./project-worker-search": "./src/projectWorkerSearchFixture.tsx",
  "./search-fixture": "./src/searchFixture.tsx",
});
