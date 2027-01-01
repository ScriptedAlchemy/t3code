import type { ServerConfig } from "@t3tools/contracts/server";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

type Config = Pick<ServerConfig, "environment" | "featurePlugins"> | null | undefined;

/**
 * The running generation of the release a contribution came from, or null when this environment
 * does not run exactly that release. A contribution from any other release gets no scope.
 */
export function featureContributionGeneration(
  config: Config,
  environmentId: string,
  entry: { readonly pluginId: string; readonly releaseId: string },
): string | null {
  if (config?.environment.environmentId !== environmentId) return null;
  const plugins = config.featurePlugins?.filter((plugin) => plugin.pluginId === entry.pluginId);
  const plugin = plugins?.[0];
  return plugins?.length === 1 &&
    plugin?.available &&
    plugin.releaseId === entry.releaseId &&
    plugin.hostApiVersion === featureHostCompatibility.hostApiVersion
    ? (plugin.generation ?? null)
    : null;
}

/** Releases whose views a runtime page may render in this environment. */
export function admittedRuntimeReleases(config: Config, environmentId: string) {
  return (config?.featurePlugins ?? []).flatMap(({ pluginId, releaseId }) =>
    featureContributionGeneration(config, environmentId, { pluginId, releaseId }) === null
      ? []
      : [{ pluginId, releaseId }],
  );
}
