// Standalone child fixture owns its IPC lifecycle and local HTTP listener.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

const [availableRoot, mismatchedRoot, journal] = process.argv.slice(2);
if (!availableRoot || !mismatchedRoot || !journal || !process.send)
  throw new Error("Run this fixture as the native acceptance harness's IPC child.");
process.send({ type: "started", pid: process.pid });
NodeFS.writeFileSync(journal, "");
let phase = "available";
const server = NodeHttp.createServer((request, response) => {
  const root = phase === "mismatched" ? mismatchedRoot : availableRoot;
  const path = new URL(request.url ?? "/", "http://fixture.invalid").pathname;
  const file = NodePath.resolve(root, `.${path}`);
  const allowed = file.startsWith(`${root}${NodePath.sep}`);
  const status =
    phase !== "missing" && allowed && NodeFS.existsSync(file) && NodeFS.statSync(file).isFile()
      ? 200
      : 404;
  NodeFS.appendFileSync(journal, `${JSON.stringify({ phase, path, status })}\n`);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": path.endsWith(".json") ? "application/json" : "application/javascript",
  });
  response.end(status === 200 ? NodeFS.readFileSync(file) : "Fixture release unavailable");
});

process.on("message", (message) => {
  if (message?.type !== "select" || !["available", "missing", "mismatched"].includes(message.phase))
    return;
  phase = message.phase;
  process.send({ type: "selected", phase });
});
let closing = false;
const close = () => {
  if (closing) return;
  closing = true;
  server.close(() => {
    if (process.connected) process.disconnect();
  });
  server.closeAllConnections();
};
process.on("disconnect", close);
process.on("SIGTERM", close);
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object")
    process.send({ type: "ready", port: address.port, pid: process.pid });
});
