import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

let request = "";
for await (const chunk of process.stdin) request += chunk;
const { format, project } = JSON.parse(request);
if (format !== 1) throw new Error("Unsupported project worker protocol.");

const file = "source.ts";
let previous;
let pending = true;
let running = false;
const scan = async () => {
  const bytes = await NodeFSP.readFile(NodePath.join(project.workspaceRoot, file));
  if (bytes.length > 4096) throw new Error("Fixture input exceeds its budget.");
  const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  if (sha256 === previous) return;
  previous = sha256;
  const exported = bytes.toString("utf8").matchAll(/^export const (\w+)/gm);
  const frame = { file, sha256, keys: Array.from(exported, ([, name]) => name) };
  if (!process.stdout.write(`${JSON.stringify(frame)}\n`))
    await NodeEvents.once(process.stdout, "drain");
};
const drain = async () => {
  if (running) return;
  running = true;
  try {
    while (pending) {
      pending = false;
      await scan();
    }
  } finally {
    running = false;
  }
};
const watcher = NodeFS.watch(project.workspaceRoot, (_, changed) => {
  if (changed !== file) return;
  pending = true;
  void drain().catch((cause) => {
    watcher.close();
    process.stderr.write(String(cause));
    process.exitCode = 1;
  });
});
await drain();
