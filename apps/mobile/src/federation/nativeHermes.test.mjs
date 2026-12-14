import * as NodeModule from "node:module";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const { transformSync } = require("@babel/core");
const runtimeRequire = NodeModule.createRequire(require.resolve("@module-federation/runtime"));
const runtimeCore = runtimeRequire.resolve("@module-federation/runtime-core");
const filename = NodeURL.fileURLToPath(
  new URL("./utils/load.js", NodeURL.pathToFileURL(runtimeCore)),
);
const metroRequire = NodeModule.createRequire(require.resolve("@module-federation/metro"));
const nativeLoaders = [
  require.resolve("expo/package.json"),
  metroRequire.resolve("@expo/metro-runtime/package.json"),
].map((packageFile) =>
  NodeURL.fileURLToPath(
    new URL("./src/async-require/fetchThenEvalJs.ts", NodeURL.pathToFileURL(packageFile)),
  ),
);
const plugin = require.resolve("../../babel-native-federation.cjs");

describe("native Hermes federation compatibility", () => {
  it.each(nativeLoaders)(
    "preserves the host development mode in the pinned loader: %s",
    async (filename) => {
      const source = NodeFS.readFileSync(filename, "utf8");
      expect(source).toContain("return eval(body)");
      const compiled = transformSync(NodeModule.stripTypeScriptTypes(source), {
        filename,
        configFile: false,
        babelrc: false,
        plugins: [
          plugin,
          () => ({
            visitor: {
              ImportDeclaration(path) {
                path.remove();
              },
              ExportNamedDeclaration(path) {
                path.replaceWith(path.node.declaration);
              },
            },
          }),
        ],
      }).code;
      for (const development of [true, false]) {
        const prelude = `var __DEV__=${!development}, __METRO_GLOBAL_PREFIX__="remote";`;
        let body = `${prelude} globalThis.remoteRegistered=true; 42;`;
        const context = NodeVM.createContext({
          __DEV__: development,
          fetchAsync: async () => ({ body, status: 200 }),
        });
        // Hermes eval uses the global scope, including when called directly from a function.
        context.eval = (source) => NodeVM.runInContext(source, context);
        const evaluate = NodeVM.runInContext(`${compiled}; fetchThenEvalAsync`, context);
        await expect(evaluate("http://remote/container.bundle")).resolves.toBe(42);
        expect(context.remoteRegistered).toBe(true);
        expect(context.__METRO_GLOBAL_PREFIX__).toBe("remote");
        expect(context.__DEV__).toBe(development);
        body = `${prelude} throw new Error("Remote evaluation failed");`;
        await expect(evaluate("http://remote/container.bundle")).rejects.toThrow(
          "Remote evaluation failed",
        );
        expect(context.__DEV__).toBe(development);
      }
    },
  );

  it("leaves evaluation outside Expo's native bundle loader unchanged", () => {
    const compiled = transformSync("function evaluate(body) { return eval(body); }", {
      filename: "/app/src/native.ts",
      configFile: false,
      babelrc: false,
      plugins: [plugin],
    }).code;
    expect(compiled).toContain("return eval(body)");
    expect(compiled).not.toContain("globalThis.__DEV__");
  });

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
