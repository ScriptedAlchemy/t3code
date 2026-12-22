import {
  browserHostOriginPolicy,
  inactiveBrowserOriginPolicy,
  unavailableBrowserOriginPolicy,
  type BrowserOriginPolicy,
} from "@t3tools/plugin-api/browser-host-policy";
import {
  ProviderInstallationError,
  readFeatureInstallation,
} from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

/**
 * Deny-only origin rules from this desktop's own feature selection. Without one nothing is
 * denied; a selection that exists but cannot be read blocks preview navigation instead.
 */
export class PreviewOriginPolicy extends Context.Reference<BrowserOriginPolicy>(
  "@t3tools/desktop/preview/PreviewOriginPolicy",
  { defaultValue: () => inactiveBrowserOriginPolicy },
) {}

export const layer = Layer.effect(
  PreviewOriginPolicy,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const configured = (yield* HostProcess.Environment).T3CODE_FEATURE_PLUGINS;
    // The same selection the desktop protocol serves to its renderer.
    const installed =
      environment.isDevelopment || configured !== undefined
        ? undefined
        : yield* environment.featureActivation.pipe(
            Effect.flatMap((pin) =>
              readFeatureInstallation(
                environment.stateDir,
                pin,
                environment.packagedPluginDefaults,
              ),
            ),
          );
    return yield* Effect.try({
      try: () => browserHostOriginPolicy(configured, installed),
      catch: (cause) =>
        new ProviderInstallationError({ problem: "Invalid browser origin rules.", cause }),
    });
  }).pipe(
    Effect.catch((cause) =>
      Effect.logError(
        "Cannot read browser origin rules from the feature selection; blocking preview navigation.",
        { cause },
      ).pipe(Effect.as(unavailableBrowserOriginPolicy)),
    ),
  ),
);
