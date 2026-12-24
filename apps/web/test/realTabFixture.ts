// oxlint-disable effecttsgo/node-builtin-import -- The Rstest dev server serves an independent browser bundle.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { createRsbuild, type RsbuildPlugin } from "@rsbuild/core";

import { pluginQueryImports } from "../rsbuild/assets";

export const realTabPage = "/test/real-tab.html";
export const realTabBundle = "/test/real-tab/draft.js";

export function realTabFixture(root: string): RsbuildPlugin {
  let output: string | undefined;
  let build: Promise<void> | undefined;
  const buildOnce = async () => {
    output = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-real-tab-"));
    const rsbuild = await createRsbuild({
      cwd: root,
      rsbuildConfig: {
        logLevel: "error",
        server: { publicDir: false },
        plugins: [pluginQueryImports()],
        source: {
          entry: { draft: "./test/realTabEntry.ts" },
          define: { "process.env": "{}" },
        },
        resolve: { dedupe: ["react", "react-dom"] },
        output: {
          assetPrefix: "auto",
          distPath: { root: output, js: "", jsAsync: "" },
          filename: { js: "[name].js" },
          minify: false,
        },
        tools: {
          htmlPlugin: false,
          rspack: { optimization: { splitChunks: false, runtimeChunk: false } },
        },
      },
    });
    await rsbuild.build();
  };

  return {
    name: "t3code:real-tab-fixture",
    setup(api) {
      api.onBeforeStartDevServer(({ server }) => {
        server.middlewares.use(realTabPage, (_request, response) => {
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end("<!doctype html><html lang=en><title>Test tab</title><body></body></html>");
        });
        server.middlewares.use("/test/real-tab", (request, response, next) => {
          const name = new URL(request.url ?? "/", "http://fixture").pathname.slice(1);
          if (!/^[\w.~%-]+\.js$/.test(name)) return next();
          build ??= buildOnce();
          void build
            .then(() => NodeFSP.readFile(NodePath.join(output!, name)))
            .then((body) => {
              response.setHeader("Content-Type", "text/javascript; charset=utf-8");
              response.end(body);
            }, next);
        });
      });
      api.onCloseDevServer(async () => {
        await build?.catch(() => {});
        if (output) await NodeFSP.rm(output, { recursive: true, force: true });
      });
    },
  };
}
