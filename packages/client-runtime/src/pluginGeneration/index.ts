import {
  resolvePluginGeneration,
  WS_METHODS,
  type PluginGenerationUsage,
  type ServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import type { Atom } from "effect/reactivity";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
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

type FeatureConfig = Pick<ServerConfig, "featurePlugins"> | null | undefined;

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
