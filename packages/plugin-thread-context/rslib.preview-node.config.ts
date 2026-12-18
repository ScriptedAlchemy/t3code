import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("preview-node", "t3_preview_fixture_node", {
  "./preview": "./src/previewServer.ts",
});
