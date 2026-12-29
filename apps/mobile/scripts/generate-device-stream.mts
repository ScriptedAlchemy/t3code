import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { build } from "esbuild";

const mobileRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

async function generateWebViewScript(feature: string, name: string) {
  const stem = `${name.toLowerCase()}-stream`;
  const result = await build({
    entryPoints: [NodePath.join(mobileRoot, "src/features", feature, `${stem}.browser.ts`)],
    globalName: `T3${name}Stream`,
    bundle: true,
    write: false,
    target: "es2022",
    minify: true,
    format: "iife",
  });
  const chunk = result.outputFiles[0];
  if (!chunk) throw new Error(`${name} build did not emit a script.`);
  const root = NodePath.join(mobileRoot, ".generated", stem);
  await NodeFSP.mkdir(root, { recursive: true });
  for (const [file, contents] of [
    ["index.js", `module.exports = ${JSON.stringify(chunk.text)};\n`],
    ["package.json", '{"main":"index.js"}\n'],
  ] as const) {
    const destination = NodePath.join(root, file);
    const previous = await NodeFSP.readFile(destination, "utf8").catch(() => null);
    if (previous !== contents) await NodeFSP.writeFile(destination, contents);
  }
}

export const generateDeviceStreamScript = () => generateWebViewScript("devices", "Device");
export const generatePreviewStreamScript = () => generateWebViewScript("browser", "Preview");
