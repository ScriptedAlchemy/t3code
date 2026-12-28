import type { PluginGenerationUsage } from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  DEFAULT_PLUGIN_DAILY_CALL_LIMIT,
  resolvePluginGeneration,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { formatTokens } from "@t3tools/shared/usageFormat";
import type * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { settingLock } from "../providerAdvanced.ts";
import type { ProvidersEnvironment } from "../providersMatrix.ts";
import type { ChoiceTarget } from "../scopedChoice.ts";
import type { SwitchTarget } from "../scopedSwitch.ts";
import { createEnvironmentRpcQueryAtomFamily } from "../state/runtime.ts";

export function createPluginGenerationAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    usage: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "plugin-generation:usage",
      tag: WS_METHODS.pluginsGenerationUsage,
      staleTimeMs: 0,
      refreshIntervalMs: 60_000,
    }),
  };
}

export interface PluginGenerationConfig {
  readonly featurePlugins?: ServerConfig["featurePlugins"];
  readonly environment?: {
    readonly capabilities?: Pick<
      ServerConfig["environment"]["capabilities"],
      "pluginGenerationControls" | "modelEvaluations"
    >;
  };
}
type FeatureConfig = PluginGenerationConfig | null | undefined;

/** Older servers ignore these settings and let plugins call models. */
export const supportsPluginGeneration = (config: FeatureConfig) =>
  config?.environment?.capabilities?.pluginGenerationControls === true;

export const usesPluginGeneration = (config: FeatureConfig, pluginId: string) =>
  config?.featurePlugins?.some(
    (plugin) => plugin.usesModels === true && plugin.pluginId === pluginId,
  ) ?? false;

export const generationPluginIds = (configs: ReadonlyArray<FeatureConfig>) =>
  [
    ...new Set(
      configs.flatMap((config) =>
        (config?.featurePlugins ?? []).flatMap((plugin) =>
          plugin.usesModels === true ? [plugin.pluginId] : [],
        ),
      ),
    ),
  ].sort();

/**
 * The part of a save one server may receive. A server without the plugin must not store consent
 * for it: installing the plugin there later would find it already on.
 */
export function pluginGenerationPatchFor(
  config: FeatureConfig,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  if (patch.pausePluginGeneration === undefined && patch.pluginGeneration === undefined)
    return patch;
  const { pausePluginGeneration, pluginGeneration = {}, ...rest } = patch;
  if (!supportsPluginGeneration(config)) return rest;
  const listed = Object.entries(pluginGeneration).filter(([pluginId]) =>
    usesPluginGeneration(config, pluginId),
  );
  return {
    ...rest,
    ...(pausePluginGeneration !== undefined && { pausePluginGeneration }),
    ...(listed.length > 0 && { pluginGeneration: Object.fromEntries(listed) }),
  };
}

/** Why the section lists no plugins, or which servers it cannot control. */
export function pluginGenerationNotice(
  environments: ReadonlyArray<{ readonly label: string; readonly serverConfig: FeatureConfig }>,
  resolve: M = mSource,
): string | null {
  if (environments.length === 0) return resolve(msg("Connect an environment to see its plugins."));
  const older = environments.filter(({ serverConfig }) => !supportsPluginGeneration(serverConfig));
  if (older.length > 0)
    return resolve(
      msg`These settings do not limit plugins on ${{
        // A project can have several checkouts on one environment.
        environments: [...new Set(older.map(({ label }) => label))].join(", "),
      }}. Update T3 Code there to use them.`,
    );
  // Evaluations use their own consent switch and share the global pause.
  if (
    environments.some(
      ({ serverConfig }) => serverConfig?.environment?.capabilities?.modelEvaluations,
    )
  )
    return null;
  return generationPluginIds(environments.map(({ serverConfig }) => serverConfig)).length === 0
    ? resolve(msg("No plugin on your connected environments calls a model in the background."))
    : null;
}

/** Whether the pause covers one plugin's servers: all of them, some, or none (null). */
export function pluginGenerationPausedLabel(
  installed: ReadonlyArray<{
    readonly label: string;
    readonly settings: Pick<ServerSettings, "pausePluginGeneration">;
  }>,
  resolve: M = mSource,
): string | null {
  const paused = installed.filter(({ settings }) => settings.pausePluginGeneration);
  if (paused.length === 0) return null;
  return paused.length === installed.length
    ? resolve(msg("Paused by the switch above."))
    : resolve(msg`Paused on ${{ environments: paused.map(({ label }) => label).join(", ") }}.`);
}

/** One plugin's choice across servers; null where they differ. */
export function uniformPluginGeneration(
  settings: ReadonlyArray<Pick<ServerSettings, "pluginGeneration">>,
  pluginId: string,
) {
  const [first, ...rest] = settings.map((entry) => resolvePluginGeneration(entry, pluginId));
  return {
    enabled: first && rest.every((entry) => entry.enabled === first.enabled) ? first.enabled : null,
    dailyCallLimit:
      first && rest.every((entry) => entry.dailyCallLimit === first.dailyCallLimit)
        ? first.dailyCallLimit
        : null,
  };
}

export function pluginGenerationUsageLabel(
  usage: PluginGenerationUsage,
  pluginId: string,
  limit: number,
  resolve: M = mSource,
): string {
  const { calls, tokens } = usage.plugins.find((entry) => entry.pluginId === pluginId) ?? {
    calls: 0,
    tokens: null,
  };
  if (calls >= limit)
    return tokens === null
      ? resolve(msg`${{ calls }} of ${{ limit }} calls today. Stopped until midnight.`)
      : resolve(
          msg`${{ calls }} of ${{ limit }} calls today, ${{ tokens: formatTokens(tokens) }} tokens. Stopped until midnight.`,
        );
  return tokens === null
    ? resolve(msg`${{ calls }} of ${{ limit }} calls today`)
    : resolve(
        msg`${{ calls }} of ${{ limit }} calls today, ${{ tokens: formatTokens(tokens) }} tokens`,
      );
}

const DAILY_LIMIT_CHOICES = [10, 25, DEFAULT_PLUGIN_DAILY_CALL_LIMIT, 100, 250, 500];

/** The limits to pick from, with what is saved now, such as one typed on web. */
export const pluginDailyLimitOptions = (saved: ReadonlyArray<number>): ReadonlyArray<number> =>
  [...new Set([...DAILY_LIMIT_CHOICES, ...saved])].sort((left, right) => left - right);

/** The pause on every environment that enforces it. */
export const pluginPauseTargets = (
  environments: ReadonlyArray<ProvidersEnvironment>,
): ReadonlyArray<SwitchTarget<ProvidersEnvironment>> =>
  environments.flatMap((environment) => {
    const { config } = environment;
    if (config === null || !supportsPluginGeneration(config)) return [];
    const lock = settingLock(environment, "pausePluginGeneration", environment.canWriteSettings);
    return [
      { environment, on: config.settings.pausePluginGeneration, blocked: { on: lock, off: lock } },
    ];
  });

/** One plugin's consent and limit wherever it is installed and the server enforces them. */
export function pluginGenerationTargets(
  environments: ReadonlyArray<ProvidersEnvironment>,
  pluginId: string,
) {
  const enabled: SwitchTarget<ProvidersEnvironment>[] = [];
  const dailyCallLimit: ChoiceTarget<ProvidersEnvironment, number>[] = [];
  for (const environment of environments) {
    const { config } = environment;
    if (
      config === null ||
      !supportsPluginGeneration(config) ||
      !usesPluginGeneration(config, pluginId)
    )
      continue;
    const saved = resolvePluginGeneration(config.settings, pluginId);
    const lock = settingLock(environment, "pluginGeneration", environment.canWriteSettings);
    enabled.push({ environment, on: saved.enabled, blocked: { on: lock, off: lock } });
    dailyCallLimit.push({ environment, value: saved.dailyCallLimit, blocked: lock });
  }
  return { enabled, dailyCallLimit };
}
