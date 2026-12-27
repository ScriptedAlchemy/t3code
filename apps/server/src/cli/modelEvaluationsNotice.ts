import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { readServerSettingsFromDisk } from "../serverSettings.ts";
import { hostShellWord } from "./invocation.ts";

const PLUGIN_ID = "t3/model-evaluations";

/** Tells someone who opted in to model evaluations that no plugin is there to score. Reads only. */
export const reportModelEvaluationsPlugin = Effect.fn("cli.reportModelEvaluationsPlugin")(
  function* (config: ServerConfig.ServerConfig["Service"], explicitBaseDir: Option.Option<string>) {
    const settings = yield* readServerSettingsFromDisk.pipe(
      Effect.provide(ManagedPolicy.layer.pipe(Layer.provideMerge(ServerConfig.layer(config)))),
    );
    if (!settings.enableModelEvaluations) return;
    // This variable replaces the installed selection.
    if ((yield* HostProcess.Environment).T3CODE_FEATURE_PLUGINS !== undefined) return;
    const { FeaturePluginInstaller, layer } = yield* Effect.promise(
      () => import("../plugins/FeaturePluginInstaller.ts"),
    );
    const status = yield* FeaturePluginInstaller.pipe(
      Effect.flatMap((installer) => installer.status("active", { checkCompanions: false })),
      Effect.provide(layer(config.stateDir)),
    );
    const plugin = status?.plugins.find(({ release }) => release.pluginId === PLUGIN_ID);
    // An unavailable plugin also reads as disabled, but enabling it would not help.
    const unavailable = status?.unavailable.some(({ pluginId }) => pluginId === PLUGIN_ID);
    if (plugin?.enabled) return;

    const baseDir = Option.isSome(explicitBaseDir)
      ? ` --base-dir ${hostShellWord(yield* HostProcess.Platform, config.baseDir)}`
      : "";
    const [state, fix] = unavailable
      ? [
          "installed but cannot run",
          `Run \`t3 plugins list${baseDir}\` to see why. After fixing it, restart T3 Code.`,
        ]
      : plugin
        ? [
            "disabled",
            "Enable it in Settings → Plugins, then restart T3 Code. `t3 plugins get` does not enable a disabled plugin.",
          ]
        : ["not installed", `Run \`t3 plugins get ${PLUGIN_ID}${baseDir}\`, then restart T3 Code.`];
    yield* Console.log(
      [
        `Model evaluations are on, but the ${PLUGIN_ID} plugin is ${state}. T3 Code cannot score tasks without it. Saved scores are kept.`,
        `  ${fix}`,
        settings.pausePluginGeneration
          ? "  Plugin model use is also paused. T3 Code does not call the judge model until you turn that off in Settings → Plugins."
          : "  Judge model calls can start right after the restart, including for some earlier tasks. To prevent them, first turn on Pause plugin model use in Settings → Plugins.",
      ].join("\n"),
    );
  },
  // A hint must not fail the command that prints it.
  (effect) => Effect.ignore(effect),
);
