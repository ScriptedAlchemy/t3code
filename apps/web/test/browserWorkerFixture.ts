// oxlint-disable effecttsgo/node-builtin-import -- Rstest's HTTP server serves these independent worker bundles.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { createRsbuild, type RsbuildPlugin } from "@rsbuild/core";

import { pluginQueryImports } from "../rsbuild/assets";

export function browserWorkerFixture(root: string): RsbuildPlugin {
  let directory: string | undefined;
  let build: Promise<void> | undefined;
  const buildOnce = async () => {
    directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rstest-workers-"));
    const rsbuild = await createRsbuild({
      cwd: root,
      rsbuildConfig: {
        logLevel: "error",
        server: { publicDir: false },
        plugins: [pluginQueryImports()],
        source: {
          entry: {
            "image-decode": "./src/components/files/imageDecode.worker.ts",
            "large-text": "./src/components/files/largeText.worker.ts",
            spreadsheet: "./src/components/files/office/spreadsheet.worker.ts",
          },
        },
        output: {
          assetPrefix: "auto",
          distPath: { root: directory, js: "", jsAsync: "" },
          filename: { js: "[name].js" },
          minify: false,
        },
        tools: {
          htmlPlugin: false,
          rspack: {
            target: "webworker",
            output: { module: true, chunkFormat: "module", chunkLoading: "import" },
            optimization: { splitChunks: false, runtimeChunk: false },
          },
        },
      },
    });
    await rsbuild.build();
  };
  return {
    name: "t3code:browser-worker-fixture",
    setup(api) {
      api.onBeforeStartDevServer(({ server }) => {
        server.middlewares.use("/test/browser-workers", (request, response, next) => {
          const relative = new URL(request.url ?? "/", "http://fixture").pathname.slice(1);
          if (!/^(?:static\/[\w.-]+\/)?[\w.~%-]+$/.test(relative)) return next();
          build ??= buildOnce();
          void build
            .then(() => NodeFSP.readFile(NodePath.join(directory!, relative)))
            .then((content) => {
              response.setHeader(
                "Content-Type",
                relative.endsWith(".js")
                  ? "text/javascript; charset=utf-8"
                  : "application/octet-stream",
              );
              response.end(content);
            }, next);
        });
      });
      api.onCloseDevServer(async () => {
        await build?.catch(() => {});
        if (directory) await NodeFSP.rm(directory, { recursive: true, force: true });
      });
    },
  };
}
