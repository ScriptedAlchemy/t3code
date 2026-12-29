import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import { readSettingsObject, updateSettingsFile } from "../cli/theme.ts";
import { featureToolName } from "./canonicalIdentity.ts";

type SettingsFile = Readonly<Record<string, unknown>>;

/** A running server keeps its own settings writes out while the file is edited. */
export const PluginSettingsLock = Context.Reference<
  <E, R>(edit: Effect.Effect<void, E, R>) => Effect.Effect<void, E | ServerSettingsError, R>
>("t3/plugins/PluginSettingsLock", { defaultValue: () => (edit) => edit });

const PLUGIN_TOOL = /^t3_plugin_[0-9a-f]{16}_(.+)$/s;

function revokedFeatureConsents(settings: SettingsFile, pluginIds: ReadonlySet<string>) {
  const { externalHistory, enableModelEvaluations } = settings;
  const history =
    pluginIds.has("t3/external-history") &&
    Predicate.hasProperty(externalHistory, "enabled") &&
    externalHistory.enabled === true;
  const evaluations = pluginIds.has("t3/model-evaluations") && enableModelEvaluations === true;
  if (!history && !evaluations) return undefined;
  return {
    ...(history && { externalHistory: { ...externalHistory, enabled: false } }),
    ...(evaluations && { enableModelEvaluations: false }),
  };
}

/**
 * These grants name the plugin or its capability, so another installation could inherit them.
 * A plugin's own saved settings are its data and stay.
 */
function withoutPluginPermissions(
  settings: SettingsFile,
  pluginIds: ReadonlySet<string>,
): Record<string, unknown> {
  const { pluginGeneration, codexMcpToolApprovals } = settings;
  const isTheirs = (approval: unknown) => {
    const tool = Predicate.hasProperty(approval, "tool") ? approval.tool : undefined;
    const localId = typeof tool === "string" ? PLUGIN_TOOL.exec(tool)?.[1] : undefined;
    return (
      localId !== undefined &&
      [...pluginIds].some((pluginId) => featureToolName(pluginId, localId) === tool)
    );
  };
  return {
    ...settings,
    ...revokedFeatureConsents(settings, pluginIds),
    ...(Predicate.isObject(pluginGeneration) && {
      pluginGeneration: Object.fromEntries(
        Object.entries(pluginGeneration).filter(([pluginId]) => !pluginIds.has(pluginId.trim())),
      ),
    }),
    ...(Array.isArray(codexMcpToolApprovals) && {
      codexMcpToolApprovals: codexMcpToolApprovals.filter((approval) => !isTheirs(approval)),
    }),
  };
}

export const forgetPluginPermissions = Effect.fn("PluginPermissions.forget")(function* (
  settingsPath: string,
  pluginIds: ReadonlySet<string>,
) {
  const { settings } = yield* readSettingsObject(settingsPath);
  if (
    settings.pluginGeneration === undefined &&
    settings.codexMcpToolApprovals === undefined &&
    !revokedFeatureConsents(settings, pluginIds)
  )
    return;
  yield* updateSettingsFile(settingsPath, (current) =>
    withoutPluginPermissions(current, pluginIds),
  );
});
