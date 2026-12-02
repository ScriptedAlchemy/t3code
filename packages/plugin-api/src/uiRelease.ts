import * as Schema from "effect/Schema";

import { ProviderPluginRelease } from "./release.ts";
import type { UiPlugin } from "./ui.ts";

export const UI_PLUGIN_API_VERSION = "1";

const LocalId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/),
  Schema.isMaxLength(128),
);
const ContributionId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*(?:\/[a-zA-Z][a-zA-Z0-9._-]*){2,}$/),
);
const orderFields = {
  localId: LocalId,
  order: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  before: Schema.optionalKey(Schema.Array(ContributionId)),
  after: Schema.optionalKey(Schema.Array(ContributionId)),
};

export const UiContributionDeclaration = Schema.Union([
  Schema.Struct({ ...orderFields, kind: Schema.Literals(["toolbar", "decorator"]) }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("replacement"),
    slots: Schema.Array(Schema.Literals(["controls", "toolbar"])),
  }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("composer.intent.validate"),
    required: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type UiContributionDeclaration = typeof UiContributionDeclaration.Type;

export const UiPluginRelease = Schema.Struct({
  format: Schema.Literal(1),
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
  hostApiVersion: ProviderPluginRelease.fields.hostApiVersion,
  reactVersion: ProviderPluginRelease.fields.effectVersion,
  contributions: Schema.NonEmptyArray(UiContributionDeclaration),
  artifacts: Schema.Struct({ web: ProviderPluginRelease.fields.artifacts.fields.web }),
});
export type UiPluginRelease = typeof UiPluginRelease.Type;

export const UiPluginSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(Schema.Struct({ enabled: Schema.Boolean, release: UiPluginRelease })),
  selectedReplacement: Schema.optionalKey(ContributionId),
});
export type UiPluginSelection = typeof UiPluginSelection.Type;

const decodeSelection = Schema.decodeUnknownSync(UiPluginSelection);
export const uiContributionId = (pluginId: string, localId: string) => `${pluginId}/${localId}`;

export function decodeUiPluginSelection(input: unknown): UiPluginSelection {
  const selection = decodeSelection(input);
  const plugins = new Set<string>();
  for (const { release } of selection.plugins) {
    if (plugins.has(release.pluginId))
      throw new Error(`UI plugin '${release.pluginId}' has more than one selected release.`);
    plugins.add(release.pluginId);
    const localIds = new Set<string>();
    for (const contribution of release.contributions) {
      if (localIds.has(contribution.localId))
        throw new Error(
          `UI contribution '${uiContributionId(release.pluginId, contribution.localId)}' is duplicated.`,
        );
      localIds.add(contribution.localId);
      if (
        contribution.kind === "replacement" &&
        (contribution.slots.length !== 2 ||
          !contribution.slots.includes("controls") ||
          !contribution.slots.includes("toolbar"))
      ) {
        throw new Error(
          "A composer replacement must preserve the controls and toolbar slots exactly once.",
        );
      }
    }
  }
  // A replacement whose plugin is disabled, or that no release declares, must not stop the app
  // from booting: the composer falls back to its built-in layout.
  const selectedReplacement = selection.plugins.some(
    ({ enabled, release }) =>
      enabled &&
      release.contributions.some(
        (entry) =>
          entry.kind === "replacement" &&
          uiContributionId(release.pluginId, entry.localId) === selection.selectedReplacement,
      ),
  )
    ? selection.selectedReplacement
    : undefined;
  if (selectedReplacement === selection.selectedReplacement) return selection;
  const { selectedReplacement: _dropped, ...rest } = selection;
  return selectedReplacement === undefined ? rest : { ...rest, selectedReplacement };
}

export interface UiHostCompatibility {
  readonly hostApiVersion: string;
  readonly reactVersion: string;
}

export function validateUiReleaseCompatibility(
  release: UiPluginRelease,
  host: UiHostCompatibility,
): void {
  if (release.hostApiVersion !== host.hostApiVersion)
    throw new Error(`UI plugin '${release.pluginId}' requires a different UI API version.`);
  if (release.reactVersion !== host.reactVersion)
    throw new Error(`UI plugin '${release.pluginId}' requires a different React version.`);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export function validateUiPluginIdentity(module: unknown, release: UiPluginRelease): UiPlugin {
  if (!isRecord(module) || !isRecord(module.uiPlugin))
    throw new Error("A UI remote must export uiPlugin.");
  const plugin = module.uiPlugin;
  if (
    plugin.pluginId !== release.pluginId ||
    plugin.releaseId !== release.releaseId ||
    plugin.hostApiVersion !== release.hostApiVersion ||
    plugin.target !== "web"
  ) {
    throw new Error(`UI remote '${release.pluginId}' does not match its selected release.`);
  }
  if (
    !Array.isArray(plugin.contributions) ||
    plugin.contributions.length !== release.contributions.length ||
    (plugin.activate !== undefined && typeof plugin.activate !== "function")
  ) {
    throw new Error(`UI remote '${release.pluginId}' has invalid contributions or activation.`);
  }
  const localIds = new Set<string>();
  for (const contribution of plugin.contributions) {
    if (
      !isRecord(contribution) ||
      typeof contribution.localId !== "string" ||
      localIds.has(contribution.localId)
    )
      throw new Error("A UI remote has invalid or duplicate contribution identities.");
    localIds.add(contribution.localId);
    const declared = release.contributions.find((entry) => entry.localId === contribution.localId);
    if (!declared || contribution.kind !== declared.kind)
      throw new Error("A UI remote has an undeclared contribution.");
    if (declared.kind === "composer.intent.validate") {
      if (typeof contribution.validate !== "function") {
        throw new Error("A UI remote has an invalid contribution implementation.");
      }
    } else if (typeof contribution.Component !== "function") {
      throw new Error(
        "A UI remote has an invalid contribution implementation: export a function or class component; wrap memo, lazy, or forwardRef in a function.",
      );
    }
  }
  return plugin as unknown as UiPlugin;
}
