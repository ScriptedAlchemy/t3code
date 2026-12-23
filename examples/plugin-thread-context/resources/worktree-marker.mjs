import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

// The first line is the host's launch envelope. Each later line is one query.
let launched = false;
for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  if (!launched) {
    launched = true;
    continue;
  }
  const { id, repositoryRoot } = JSON.parse(line);
  const marker = repositoryRoot
    ? await NodeFSP.readFile(NodePath.join(repositoryRoot, "marker.txt"), "utf8")
    : "";
  process.stdout.write(JSON.stringify({ id, value: { marker: marker.trim() } }) + "\n");
}
