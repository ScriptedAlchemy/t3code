import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

let request = "";
for await (const chunk of process.stdin) request += chunk;
const { format, project, cache, input } = JSON.parse(request);
if (format !== 1) throw new Error("Unsupported project worker protocol.");
const filename = NodePath.join(cache.directory, "index.json");
const model = await NodeFSP.readFile(input.modelPath, "utf8");
let previous = input.cursor;
let restored = false;
try {
  const saved = JSON.parse(await NodeFSP.readFile(filename, "utf8"));
  if (saved.cacheRevision === cache.revision && saved.version >= (previous?.version ?? 0)) {
    previous = saved;
    restored = true;
  }
} catch (cause) {
  if (cause.code !== "ENOENT") throw cause;
}

let initial = true;
let pending = true;
let running = false;
const scan = async () => {
  const text = await NodeFSP.readFile(NodePath.join(project.workspaceRoot, "source.txt"), "utf8");
  if (Buffer.byteLength(text) > 4096) throw new Error("Fixture input exceeds its budget.");
  const unchanged = previous?.cacheRevision === cache.revision && previous.text === text;
  if (!initial && unchanged) return;
  initial = false;
  previous = {
    cacheRevision: cache.revision,
    version: unchanged ? previous.version : (previous?.version ?? 0) + 1,
    text,
    bytes: Buffer.byteLength(text),
    model,
  };
  await NodeFSP.writeFile(`${filename}.next`, JSON.stringify(previous));
  await NodeFSP.rename(`${filename}.next`, filename);
  const frame = { ...previous, pid: process.pid, restored };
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
const watcher = NodeFS.watch(project.workspaceRoot, (_, file) => {
  if (file !== "source.txt") return;
  pending = true;
  void drain().catch((cause) => {
    watcher.close();
    process.stderr.write(String(cause));
    process.exitCode = 1;
  });
});
await drain();
