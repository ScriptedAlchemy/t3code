// oxlint-disable effecttsgo/node-builtin-import -- the Rstest dev server serves emitted fixture files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { createRsbuild, type RsbuildPlugin } from "@rsbuild/core";
import {
  uiHostContextProducerShares,
  uiClientShareKeys,
  uiShareConfig,
} from "@t3tools/plugin-api/ui-sharing";
import { UI_PLUGIN_API_VERSION } from "@t3tools/plugin-api/ui-release";

import { contextVersions } from "../rsbuild/contextVersions.ts";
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
  readonly contexts?: ReturnType<typeof uiHostContextProducerShares>;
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
          shared: { ...shared, ...input.contexts },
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
export function pluginHostFixture(): RsbuildPlugin {
  let output: string | undefined;
  return {
    name: "t3code:plugin-host-fixture",
    setup(api) {
      api.onBeforeStartDevServer(async ({ server }) => {
        output = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-plugin-host-"));
        await emitPluginHostFixture(output);
        await emit({
          name: "example_context",
          contexts: uiHostContextProducerShares(contextVersions, (key) =>
            NodeURL.fileURLToPath(import.meta.resolve(key)),
          ),
          directory: NodePath.join(output, "federation/installed/context"),
          exposes: { "./probe": "./context.tsx" },
          remotes: {},
        });
        const installed = NodePath.join(output, "federation/installed");
        server.middlewares.use("/federation/installed", (request, response, next) => {
          const pathname = new URL(request.url ?? "/", "http://fixture").pathname;
          const file = NodePath.join(installed, pathname);
          void NodeFSP.readFile(file).then(
            (body) => {
              response.setHeader(
                "content-type",
                file.endsWith(".json") ? "application/json" : "text/javascript; charset=utf-8",
              );
              response.end(body);
            },
            () => next(),
          );
        });
      });
      api.onCloseDevServer(async () => {
        if (output) await NodeFSP.rm(output, { recursive: true, force: true });
      });
    },
  };
}
