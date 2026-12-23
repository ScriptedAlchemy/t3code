// usage: node run.mjs <model> [CONST=false ...]
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { createRequire } from "node:module";
const { check, compile } = await import(createRequire(new URL("../scripts/", import.meta.url)).resolve("tla"));
const [file, ...off] = process.argv.slice(2);
let source = readFileSync(file, "utf8");
for (const rule of off) {
  const on = `const ${rule}: boolean = true;`;
  if (!source.includes(on)) throw new Error(`missing ${on}`);
  source = source.replace(on, `const ${rule}: boolean = false;`);
}
const compiled = await compile({ source, fileName: basename(file), files: new Map() });
const r = await check({ ...compiled, workers: 1, maxSetSize: 5000, maxStoredValues: 50_000_000, maxHeapObjects: 10_000_000, onPrint: () => {} });
console.log(basename(file), off.join(",") || "(all on)", "=>", r.status, "states", r.distinctStates,
  r.violation ? `VIOLATION ${r.violation.name}: ${r.violation.trace.slice(1).map((s) => s.label?.split(" line ")[0] ?? s.action).join(" -> ")}` : "");
