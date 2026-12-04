import * as Schema from "effect/Schema";

import { FeatureProvidedService, FeatureServiceDependency } from "./featureServices.ts";
import { ProviderPluginRelease } from "./release.ts";

// Additive declarations keep v1; older hosts reject unknown kinds before loading remote code.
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

const pageTitle = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(120),
);
const pageTerms = Schema.Array(
  Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(100)),
).check(Schema.isMaxLength(24));
const commonSetting = {
  id: LocalId,
  label: pageTitle,
  searchTerms: Schema.optionalKey(pageTerms),
  scopes: Schema.NonEmptyArray(Schema.Literals(["environment", "project"])),
};
export const PluginSettingField = Schema.Union([
  Schema.Struct({ ...commonSetting, kind: Schema.Literal("boolean"), default: Schema.Boolean }),
  Schema.Struct({
    ...commonSetting,
    kind: Schema.Literal("number"),
    default: Schema.Number.check(Schema.isFinite()),
  }),
  Schema.Struct({
    ...commonSetting,
    kind: Schema.Literal("text"),
    default: Schema.String.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    ...commonSetting,
    kind: Schema.Literal("secret-reference"),
    default: Schema.Null,
  }),
]);
export type PluginSettingField = typeof PluginSettingField.Type;
const pageFields = { ...orderFields, title: pageTitle, searchTerms: Schema.optionalKey(pageTerms) };
export const UiContributionDeclaration = Schema.Union([
  Schema.Struct({ ...pageFields, kind: Schema.Literal("navigation.page") }),
  Schema.Struct({
    ...pageFields,
    kind: Schema.Literal("settings.page"),
    fields: Schema.optionalKey(Schema.Array(PluginSettingField).check(Schema.isMaxLength(64))),
  }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("browser.navigation.deny"),
    origins: Schema.NonEmptyArray(Schema.String.check(Schema.isMaxLength(512))).check(
      Schema.isMaxLength(64),
    ),
  }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("composer.context.codec"),
    schemaVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("workspace.panel"),
    title: Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(120)),
  }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("pull-request.code-view"),
    label: Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literals([
      "toolbar",
      "decorator",
      "browser.toolbar",
      "browser.menu",
      "browser.panel",
      "composer.editor",
      "search.source",
    ]),
  }),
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
  contributions: Schema.Array(UiContributionDeclaration),
  artifacts: Schema.Struct({ web: ProviderPluginRelease.fields.artifacts.fields.web }),
  providedServices: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureProvidedService).check(Schema.isMaxLength(32)),
  ),
  requiredServices: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureServiceDependency).check(Schema.isMaxLength(32)),
  ),
  optionalServices: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureServiceDependency).check(Schema.isMaxLength(32)),
  ),
});
export type UiPluginRelease = typeof UiPluginRelease.Type;

export const UiPluginSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(Schema.Struct({ enabled: Schema.Boolean, release: UiPluginRelease })),
  selectedReplacement: Schema.optionalKey(ContributionId),
  selectedEditor: Schema.optionalKey(ContributionId),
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
    if (
      release.contributions.length === 0 &&
      release.providedServices === undefined &&
      release.requiredServices === undefined &&
      release.optionalServices === undefined
    )
      throw new Error(`UI plugin '${release.pluginId}' declares no contribution or service.`);
    for (const declaration of release.contributions) {
      if (
        declaration.kind === "settings.page" &&
        declaration.fields &&
        new Set(declaration.fields.map((field) => field.id)).size !== declaration.fields.length
      ) {
        throw new Error("Duplicate field ID on a plugin settings page.");
      }
    }
    const localIds = new Set<string>();
    for (const contribution of release.contributions) {
      if (localIds.has(contribution.localId))
        throw new Error(
          `UI contribution '${uiContributionId(release.pluginId, contribution.localId)}' is duplicated.`,
        );
      localIds.add(contribution.localId);
      if (contribution.kind === "browser.navigation.deny") {
        for (const origin of contribution.origins) {
          const parsed = URL.parse(origin);
          if (
            !parsed ||
            !["http:", "https:"].includes(parsed.protocol) ||
            parsed.origin !== origin
          ) {
            throw new Error("A browser navigation rule needs a canonical HTTP(S) origin.");
          }
        }
      }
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

/** Compiles selected declarations once. A host evaluates the destination locally without calling a remote. */
export function compileBrowserOriginPolicy(plugins: UiPluginSelection["plugins"]) {
  const origins = new Set<string>();
  for (const { enabled, release } of plugins) {
    if (!enabled) continue;
    for (const contribution of release.contributions) {
      if (contribution.kind !== "browser.navigation.deny") continue;
      for (const origin of contribution.origins) origins.add(origin);
      if (origins.size > 1024)
        throw new Error("The distribution exceeds the browser navigation origin limit.");
    }
  }
  return Object.freeze({
    active: origins.size !== 0,
    denies: (url: string | undefined) => {
      if (origins.size === 0 || !url) return false;
      const origin = URL.parse(url)?.origin;
      return origin !== undefined && origins.has(origin);
    },
  });
}
