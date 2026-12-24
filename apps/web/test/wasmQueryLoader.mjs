import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

// Rstest instantiates every `.wasm` import. Vite's `?inline` and `?url` give a data URL and a URL
// instead, so this pitching loader answers before Rstest's own `.wasm` loader runs.
export function pitch() {
  if (/[?&]inline(?:&|=|$)/.test(this.resourceQuery)) {
    const bytes = NodeFS.readFileSync(this.resourcePath);
    return `export default ${JSON.stringify(`data:application/wasm;base64,${bytes.toString("base64")}`)};`;
  }
  return `export default ${JSON.stringify(NodeURL.pathToFileURL(this.resourcePath).href)};`;
}

export default function wasmQueryLoader(source) {
  return source;
}
