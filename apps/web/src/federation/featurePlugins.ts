import { assertPluginArtifactPath } from "@t3tools/plugin-api/artifacts";
import {
  decodeFeaturePluginSelection,
  toFeatureUiRelease,
  validateFeatureReleaseCompatibility,
} from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { UiPluginRelease, UiPluginSelection } from "@t3tools/plugin-api/ui-release";
import * as Schema from "effect/Schema";

import { activateUiPlugins, prepareUiPlugins } from "./uiPlugins";

function parse(input: unknown): unknown {
  if (input === undefined || input === "") return { format: 1, plugins: [] };
  return typeof input === "string" ? JSON.parse(input) : input;
}

const decodeUi = Schema.decodeUnknownSync(UiPluginSelection);
const decodeRegistry = Schema.decodeUnknownSync(
  Schema.Struct({
    format: Schema.Literal(1),
    plugins: Schema.Array(
      Schema.Struct({
        release: UiPluginRelease,
        effectVersion: Schema.String,
        evidence: Schema.optionalKey(Schema.Struct({ includeArchived: Schema.Boolean })),
      }),
    ),
  }),
);

function mergeRegistry(base: UiPluginSelection, owners: ReadonlySet<string>, input: unknown) {
  if (input !== undefined) {
    try {
      const installed = decodeRegistry(input).plugins.filter(
        ({ release }) => !owners.has(release.pluginId),
      );
      const prepared = prepareUiPlugins({
        ...base,
        plugins: [...base.plugins, ...installed.map(({ release }) => ({ enabled: true, release }))],
      });
      return { prepared, installed };
    } catch {
      // Discard the optional descriptor before activating anything. The base must still validate.
    }
  }
  return { prepared: prepareUiPlugins(base), installed: [] };
}

export function initializeFederatedFeaturePlugins(
  uiInput: unknown,
  featureInput: unknown,
  loadRemote?: Parameters<typeof activateUiPlugins>[1],
  registryInput?: unknown,
) {
  const features = decodeFeaturePluginSelection(parse(featureInput));
  // A feature plugin may declare the selected replacement, so only the merged selection validates it.
  const ui = decodeUi(parse(uiInput));
  const owners = new Set(ui.plugins.map(({ release }) => release.pluginId));
  const plugins = [...ui.plugins];
  for (const { enabled, release } of features.plugins) {
    if (owners.has(release.pluginId)) {
      throw new Error(`Plugin '${release.pluginId}' is selected as both a UI and feature release.`);
    }
    owners.add(release.pluginId);
    if (
      release.contributions.length > 0 ||
      release.providedServices?.some(({ token }) => token.target === "web") ||
      release.requiredServices?.some(({ token }) => token.target === "web") ||
      release.optionalServices?.some(({ token }) => token.target === "web")
    ) {
      plugins.push({ enabled, release: toFeatureUiRelease(release) });
    }
  }
  const { prepared, installed } = mergeRegistry({ ...ui, plugins }, owners, registryInput);
  return activateUiPlugins(prepared, loadRemote, ({ pluginId, artifacts }) => {
    const entry = installed.find(({ release }) => release.pluginId === pluginId);
    if (entry) {
      const path = /^\/api\/plugin-registry\/installed\/[a-f0-9]{64}\/(web\/.+)$/.exec(
        artifacts.web.entry,
      )?.[1];
      if (!path) throw new Error("Expected an installed web artifact.");
      assertPluginArtifactPath(path);
      if (entry.effectVersion !== featureHostCompatibility.effectVersion) {
        throw new Error(`Feature plugin '${pluginId}' requires a different Effect version.`);
      }
      return entry.evidence;
    }
    const feature = features.plugins.find(({ release }) => release.pluginId === pluginId)?.release;
    if (!feature) return undefined;
    validateFeatureReleaseCompatibility(feature, featureHostCompatibility);
    const workers = feature.projectWorkers?.filter((worker) => worker.evidence?.version === "2");
    return workers?.length
      ? { includeArchived: workers.some((worker) => worker.includeArchived === true) }
      : undefined;
  });
}
