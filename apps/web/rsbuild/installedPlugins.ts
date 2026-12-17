import * as NodeOS from "node:os";
import * as NodeURL from "node:url";

import type { RsbuildPlugin } from "@rsbuild/core";

import { stageInstalledPluginWebArtifacts } from "../../../scripts/lib/plugin-artifact-staging";

// Copies the selected installed plugins' web artifacts into public/ so the app serves them from its own origin.
export function pluginInstalledPluginArtifacts(): RsbuildPlugin {
  const stage = () =>
    stageInstalledPluginWebArtifacts(
      NodeURL.fileURLToPath(new URL("../public", import.meta.url)),
      process.env,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Rsbuild hooks have no Effect runtime.
      process.env.T3CODE_PLUGIN_ARTIFACT_TARGET_PLATFORM ?? NodeOS.platform(),
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Rsbuild hooks have no Effect runtime.
      process.env.T3CODE_PLUGIN_ARTIFACT_TARGET_ARCH ?? NodeOS.arch(),
    );
  return {
    name: "t3code:installed-plugin-artifacts",
    setup(api) {
      api.onBeforeBuild({ handler: stage, order: "pre" });
      api.onBeforeStartDevServer({ handler: stage, order: "pre" });
    },
  };
}
