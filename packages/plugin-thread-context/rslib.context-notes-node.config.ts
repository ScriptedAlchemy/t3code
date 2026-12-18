import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("context-notes-node", "t3_context_notes_fixture_node", {
  "./context-notes": "./src/contextNotesServer.ts",
});
