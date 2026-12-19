import { PluginOperationDeclaration } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { ParseOptions } from "effect/SchemaAST";
import * as Struct from "effect/Struct";

import { ProviderPluginRelease } from "./release.ts";
import { FeatureStateDeclaration, validateFeatureStateDeclaration } from "./featureState.ts";
import {
  UiContributionDeclaration,
  decodeUiPluginSelection,
  UiPluginRelease,
  UiPluginSelection,
} from "./uiMetadata.ts";

export const FEATURE_PLUGIN_API_VERSION = "1";

export const FeaturePluginRelease = Schema.Struct({
  format: Schema.Literals([1, 2]),
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
  hostApiVersion: ProviderPluginRelease.fields.hostApiVersion,
  effectVersion: ProviderPluginRelease.fields.effectVersion,
  reactVersion: ProviderPluginRelease.fields.effectVersion,
  operations: Schema.NonEmptyArray(PluginOperationDeclaration),
  contributions: Schema.NonEmptyArray(UiContributionDeclaration),
  artifacts: ProviderPluginRelease.fields.artifacts,
  state: Schema.optionalKey(FeatureStateDeclaration),
});
export type FeaturePluginRelease = typeof FeaturePluginRelease.Type;

export const FeaturePluginSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(Schema.Struct({ enabled: Schema.Boolean, release: FeaturePluginRelease })),
});
export type FeaturePluginSelection = typeof FeaturePluginSelection.Type;

export const PackableFeatureSelection = Schema.Union([
  FeaturePluginSelection,
  UiPluginSelection.mapFields(Struct.omit(["selectedReplacement", "selectedEditor"])),
]);

export const BrowserFeatureRelease = Schema.Struct({
  ...UiPluginRelease.fields,
  effectVersion: FeaturePluginRelease.fields.effectVersion,
});
export type BrowserFeatureRelease = typeof BrowserFeatureRelease.Type;

export const InstalledFeatureSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(
    Schema.Struct({
      enabled: Schema.Boolean,
      release: Schema.Union([FeaturePluginRelease, BrowserFeatureRelease]),
    }),
  ),
});
export type InstalledFeatureSelection = typeof InstalledFeatureSelection.Type;
export type ActiveFeatureSelection = InstalledFeatureSelection &
  Pick<UiPluginSelection, "selectedEditor">;
export type InstalledFeatureRelease = InstalledFeatureSelection["plugins"][number]["release"];

const decodeSelection = Schema.decodeUnknownSync(FeaturePluginSelection);
const decodeInstalledSelection = Schema.decodeUnknownSync(InstalledFeatureSelection, {
  onExcessProperty: "error",
});

export function toFeatureUiRelease(release: InstalledFeatureRelease): UiPluginRelease {
  return {
    format: 1,
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    reactVersion: release.reactVersion,
    contributions: release.contributions,
    artifacts: { web: release.artifacts.web },
  };
}

export function decodeFeaturePluginSelection(
  input: unknown,
  options?: ParseOptions,
): FeaturePluginSelection {
  const selection = decodeSelection(input, options);
  validateSelectedFeatures(selection);
  return selection;
}

export function decodeInstalledFeatureSelection(input: unknown): InstalledFeatureSelection {
  const selection = decodeInstalledSelection(input);
  validateSelectedFeatures(selection);
  return selection;
}

export function projectServerFeatures(
  selection: InstalledFeatureSelection,
): FeaturePluginSelection {
  return {
    format: 1,
    plugins: selection.plugins.flatMap(({ enabled, release }) =>
      "operations" in release ? [{ enabled, release }] : [],
    ),
  };
}

function validateSelectedFeatures(selection: InstalledFeatureSelection): void {
  const pluginIds = new Set<string>();
  const namespaces = new Set<string>();
  for (const { enabled, release } of selection.plugins) {
    if (pluginIds.has(release.pluginId)) {
      throw new Error(`Feature plugin '${release.pluginId}' has more than one selected release.`);
    }
    pluginIds.add(release.pluginId);
    if (!("operations" in release)) continue;
    validateFeatureReleaseState(release);
    if (enabled && release.state) {
      const { namespace } = release.state;
      if (namespaces.has(namespace)) {
        throw new Error(`Feature state namespace '${namespace}' has more than one owner.`);
      }
      namespaces.add(namespace);
    }
    const operationIds = new Set<string>();
    for (const operation of release.operations) {
      if (operationIds.has(operation.localId)) {
        throw new Error(
          `Feature plugin '${release.pluginId}' declares an operation more than once.`,
        );
      }
      operationIds.add(operation.localId);
    }
  }
  decodeUiPluginSelection({
    format: 1,
    plugins: selection.plugins.map(({ enabled, release }) => ({
      enabled,
      release: toFeatureUiRelease(release),
    })),
  });
}

export function validateFeatureReleaseState(release: FeaturePluginRelease): void {
  if (release.format === 1) {
    if (release.state !== undefined) {
      throw new Error("Stateful feature releases require manifest format 2.");
    }
    return;
  }
  if (release.format !== 2 || release.state === undefined) {
    throw new Error("Feature release format 2 requires a state declaration.");
  }
  validateFeatureStateDeclaration(release.state);
}

export interface FeatureHostCompatibility {
  readonly hostApiVersion: string;
  readonly effectVersion: string;
}

export function validateFeatureReleaseCompatibility(
  release: FeaturePluginRelease,
  host: FeatureHostCompatibility,
): void {
  validateFeatureReleaseState(release);
  validateFeatureHostCompatibility(release, host);
}

export function validateFeatureHostCompatibility(
  release: Pick<FeaturePluginRelease, "pluginId" | "hostApiVersion" | "effectVersion">,
  host: FeatureHostCompatibility,
): void {
  if (release.hostApiVersion !== host.hostApiVersion) {
    throw new Error(
      `Feature plugin '${release.pluginId}' requires a different feature API version.`,
    );
  }
  if (release.effectVersion !== host.effectVersion) {
    throw new Error(`Feature plugin '${release.pluginId}' requires a different Effect version.`);
  }
}
