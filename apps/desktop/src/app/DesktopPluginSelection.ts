import {
  readArtifactSelection,
  resolvePluginEnvironment,
  type SelectionEnvironment,
} from "@t3tools/plugin-api/artifact-selection";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

class DesktopPluginSelection extends Context.Reference<SelectionEnvironment>(
  "@t3tools/desktop/app/DesktopPluginSelection",
  { defaultValue: () => ({}) },
) {}

export const selectedEnvironment = Effect.gen(function* () {
  return resolvePluginEnvironment(yield* DesktopPluginSelection, yield* HostProcess.Environment);
});

export const layer = Layer.effect(
  DesktopPluginSelection,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const host = yield* HostProcess.Environment;
    const root =
      host.T3CODE_PLUGIN_ARTIFACT_STORE?.trim() ||
      (environment.isPackaged
        ? environment.path.join(environment.resourcesPath, "plugin-artifacts")
        : undefined);
    return root === undefined ? {} : yield* readArtifactSelection(root);
  }),
);
