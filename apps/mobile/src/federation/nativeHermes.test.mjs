import * as NodeModule from "node:module";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const { transformSync } = require("@babel/core");
const runtimeRequire = NodeModule.createRequire(require.resolve("@module-federation/runtime"));
const runtimeCore = runtimeRequire.resolve("@module-federation/runtime-core");
const filename = NodeURL.fileURLToPath(
  new URL("./utils/load.js", NodeURL.pathToFileURL(runtimeCore)),
);
const plugin = require.resolve("../../babel-native-federation.cjs");

describe("native Hermes federation compatibility", () => {
  it("removes the pinned runtime's browser-only ESM loader from native bundles", () => {
    const source = NodeFS.readFileSync(filename, "utf8");
    expect(source).toMatch(/else import\(/);
    const compiled = transformSync(source, {
      filename,
      configFile: false,
      babelrc: false,
      plugins: [plugin],
    }).code;
    expect(compiled).not.toMatch(/(?<![.\w])import\(/);
    expect(compiled).toContain("Native federation requires a Metro artifact.");
    expect(compiled).toContain("loadEntryHook.emit");
  });

  it("leaves application dynamic imports available for Metro's native chunk loader", () => {
    const source = "async function loadEsmEntry() { return import('./nested'); }";
    const compiled = transformSync(source, {
      filename: "/app/src/native.ts",
      configFile: false,
      babelrc: false,
      plugins: [plugin],
    }).code;
    expect(compiled).toContain("import('./nested')");
    expect(compiled).not.toContain("requires a Metro artifact");
  });
});
