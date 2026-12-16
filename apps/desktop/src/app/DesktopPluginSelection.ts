import {
  readArtifactSelection,
  resolvePluginEnvironment,
  type SelectionEnvironment,
} from "@t3tools/plugin-api/artifact-selection";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { DesktopBackendInstance } from "../backend/DesktopBackendManager.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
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

export const registrySource = Effect.fn("DesktopPluginSelection.registrySource")(function* (
  primary: DesktopBackendInstance,
) {
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const registry = (yield* HostProcess.Environment).T3CODE_PLUGIN_REGISTRY?.trim();
  return {
    injectLink: !!registry && environment.path.isAbsolute(registry),
    backend: Effect.gen(function* () {
      if (!(yield* primary.waitForReady(Duration.infinity))) return;
      if (!(yield* settings.get).localEnvironmentEnabled) return;
      const config = Option.getOrUndefined(yield* primary.currentConfig);
      const secret = config?.bootstrap.desktopReadinessSecret;
      if (config && secret) return { httpBaseUrl: config.httpBaseUrl, secret };
    }),
  };
});
