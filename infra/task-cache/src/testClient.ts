import * as NodeURL from "node:url";

// Only test:cached and the protocol smoke test need the upstream native cache client.
export const testClient = NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin"));
