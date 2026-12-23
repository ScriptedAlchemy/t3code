// oxlint-disable effecttsgo/node-builtin-import -- a Vite plugin runs outside Effect and serves plain files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { createRsbuild } from "@rsbuild/core";
import { uiClientShareKeys, uiShareConfig } from "@t3tools/plugin-api/ui-sharing";
import { UI_PLUGIN_API_VERSION } from "@t3tools/plugin-api/ui-release";
import type { Plugin } from "vite-plus";

import { installedEntry } from "./pluginHostEntries.ts";

const root = NodeURL.fileURLToPath(new URL("./fixtures/plugin-host/", import.meta.url));

const shared = Object.fromEntries(
  uiClientShareKeys.flatMap((key) => {
    const config = { ...uiShareConfig(key), shareKey: key, import: false as const };
    return [
      [key, config],
      [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
    ];
  }),
);

async function emit(input: {
  readonly name: string;
  readonly directory: string;
  readonly exposes: Record<string, string>;
  readonly remotes: Record<string, string>;
}) {
  const rsbuild = await createRsbuild({
    cwd: root,
    rsbuildConfig: {
      logLevel: "error",
      source: {
        define: { "process.env.FIXTURE_HOST_API": JSON.stringify(UI_PLUGIN_API_VERSION) },
      },
      output: { assetPrefix: "auto", distPath: { root: input.directory }, cleanDistPath: false },
      tools: {
        htmlPlugin: false,
        rspack: { entry: {} },
        swc: { jsc: { transform: { react: { runtime: "automatic" } } } },
      },
      plugins: [
        pluginModuleFederation({
          name: input.name,
          filename: "remoteEntry.js",
          exposes: input.exposes,
          remotes: input.remotes,
          dts: false,
          shared,
        }),
      ],
    },
  });
  await rsbuild.build();
}

/** Emits both plugins as separate Federation builds, laid out as the installer leaves them. */
export async function emitPluginHostFixture(output: string) {
  const directory = (plugin: "alpha" | "beta") =>
    NodePath.join(output, NodePath.dirname(installedEntry(plugin)));
  await emit({
    name: "example_child",
    directory: NodePath.join(directory("alpha"), "child"),
    exposes: { "./probe": "./child.tsx" },
    remotes: { t3_api: "t3_api@t3:plugin-api" },
  });
  for (const plugin of ["alpha", "beta"] as const) {
    await emit({
      name: `example_${plugin}`,
      directory: directory(plugin),
      exposes: { "./ui": `./${plugin}.tsx` },
      remotes: plugin === "alpha" ? { plugin_child: "example_child@./child/mf-manifest.json" } : {},
    });
  }
}

/** Serves the emitted plugins from the page's own origin, as the server and desktop app do. */
export function pluginHostFixture(): Plugin {
  return {
    name: "t3code:plugin-host-fixture",
    async configureServer(server) {
      const output = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-plugin-host-"));
      await emitPluginHostFixture(output);
      server.httpServer?.once("close", () => {
        void NodeFSP.rm(output, { recursive: true, force: true });
      });
      server.middlewares.use("/federation/installed", (request, response, next) => {
        const pathname = new URL(request.url ?? "/", "http://fixture").pathname;
        const file = NodePath.join(output, "federation/installed", pathname);
        NodeFSP.readFile(file).then(
          (body) => {
            response.setHeader(
              "content-type",
              file.endsWith(".json") ? "application/json" : "text/javascript",
            );
            response.end(body);
          },
          () => next(),
        );
      });
    },
  };
}
