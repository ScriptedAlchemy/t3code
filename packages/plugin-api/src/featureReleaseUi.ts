import type { PluginScreenDeclaration } from "@t3tools/contracts/pluginScreens";
import * as Schema from "effect/Schema";

import type { FeatureProvidedService, FeatureServiceDependency } from "./featureServices.ts";

import {
  BrowserUiPluginRelease,
  COMPOSER_LAYOUT_SLOTS,
  ComposerLayoutDeclaration,
  UiContributionDeclaration,
  UiContextCodecDeclaration,
  UiViewKind,
  UiViewName,
  settingsPageFields,
  sidebarCollectionFields,
  uiCommandFields,
  uiContributionId,
  BrowserNavigationDenyDeclaration,
  type BrowserUiContributionDeclaration,
} from "./uiMetadata.ts";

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

const ComposerIntentField = Schema.Literals(["text", "dispatchMode"]);
const pageTitle = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(120),
);
const pageTerms = Schema.Array(
  Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(100)),
).check(Schema.isMaxLength(24));
const pageFields = { ...orderFields, title: pageTitle, searchTerms: Schema.optionalKey(pageTerms) };
export const FeatureUiContributionDeclaration = Schema.Union([
  ...UiContributionDeclaration.members,
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("sidebar.collection"),
    fields: sidebarCollectionFields,
  }),
  Schema.Struct({ ...orderFields, kind: UiViewKind, surface: UiViewName }),
  Schema.Struct({ ...orderFields, ...uiCommandFields }),
  ComposerLayoutDeclaration,
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("composer.intent.prepare"),
    fields: Schema.NonEmptyArray(ComposerIntentField).check(
      Schema.isMaxLength(2),
      Schema.isUnique(),
    ),
    required: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ ...pageFields, kind: Schema.Literal("navigation.page") }),
  Schema.Struct({ ...orderFields, kind: Schema.Literal("settings.page"), ...settingsPageFields }),
  BrowserNavigationDenyDeclaration,
  UiContextCodecDeclaration,
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("workspace.panel"),
    title: Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(120)),
  }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literals(["browser.toolbar", "browser.menu", "browser.panel", "search.source"]),
  }),
]);

export type FeatureUiContributionDeclaration = typeof FeatureUiContributionDeclaration.Type;

export function validateFeatureUiContributions(
  pluginId: string,
  contributions: ReadonlyArray<FeatureUiContributionDeclaration>,
): void {
  const localIds = new Set<string>();
  for (const contribution of contributions) {
    if (localIds.has(contribution.localId)) {
      throw new Error(
        `UI contribution '${uiContributionId(pluginId, contribution.localId)}' is duplicated.`,
      );
    }
    localIds.add(contribution.localId);
    if (
      contribution.kind === "settings.page" &&
      contribution.fields !== undefined &&
      new Set(contribution.fields.map((field) => field.id)).size !== contribution.fields.length
    ) {
      throw new Error("Duplicate field ID on a plugin settings page.");
    }
    if (contribution.kind === "browser.navigation.deny") {
      for (const origin of contribution.origins) {
        const parsed = URL.parse(origin);
        if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.origin !== origin) {
          throw new Error("A browser navigation rule needs a canonical HTTP(S) origin.");
        }
      }
    }
    if (
      contribution.kind === "composer.layout" &&
      (contribution.slots.length !== COMPOSER_LAYOUT_SLOTS.length ||
        COMPOSER_LAYOUT_SLOTS.some((slot) => !contribution.slots.includes(slot)))
    ) {
      throw new Error("A composer layout must preserve every host part exactly once.");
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

const ordering = (contribution: FeatureUiContributionDeclaration) => ({
  localId: contribution.localId,
  order: contribution.order,
  ...(contribution.before !== undefined && { before: contribution.before }),
  ...(contribution.after !== undefined && { after: contribution.after }),
});

/**
 * Projects one feature declaration to the exact browser shape, or returns undefined when the web
 * host cannot register that kind. Host-only fields such as navigation page search terms are omitted.
 */
export function projectBrowserUiContribution(
  contribution: FeatureUiContributionDeclaration,
): BrowserUiContributionDeclaration | undefined {
  switch (contribution.kind) {
    case "composer.drafts":
    case "composer.editor":
    case "toolbar":
    case "decorator":
    case "search.source":
    case "browser.toolbar":
    case "browser.menu":
    case "browser.panel":
      return { ...ordering(contribution), kind: contribution.kind };
    case "browser.navigation.deny":
      return { ...ordering(contribution), kind: contribution.kind, origins: contribution.origins };
    case "replacement":
      return { ...ordering(contribution), kind: contribution.kind, slots: contribution.slots };
    case "pull-request.code-view":
      return { ...ordering(contribution), kind: contribution.kind, label: contribution.label };
    case "composer.layout":
    case "composer.intent.prepare":
      return contribution;
    case "composer.intent.validate":
      return {
        ...ordering(contribution),
        kind: contribution.kind,
        ...(contribution.required !== undefined && { required: contribution.required }),
      };
    case "navigation.page":
    case "workspace.panel":
      return { ...ordering(contribution), kind: contribution.kind, title: contribution.title };
    case "view.decorator":
    case "view.replacement":
    case "view.contribution":
      return { ...ordering(contribution), kind: contribution.kind, surface: contribution.surface };
    case "composer.context.codec":
      return {
        ...ordering(contribution),
        kind: contribution.kind,
        schemaVersion: contribution.schemaVersion,
      };
    case "settings.page":
      return {
        ...ordering(contribution),
        kind: contribution.kind,
        title: contribution.title,
        ...(contribution.searchTerms !== undefined && { searchTerms: contribution.searchTerms }),
        ...(contribution.fields !== undefined && { fields: contribution.fields }),
      };
    case "command":
      return {
        ...ordering(contribution),
        kind: contribution.kind,
        title: contribution.title,
        scope: contribution.scope,
        ...(contribution.searchTerms !== undefined && { searchTerms: contribution.searchTerms }),
        ...(contribution.shortcut !== undefined && { shortcut: contribution.shortcut }),
      };
    case "sidebar.collection":
      return { ...ordering(contribution), kind: contribution.kind, fields: contribution.fields };
    default:
      return undefined;
  }
}

export interface FeatureUiReleaseSource {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: string;
  readonly reactVersion: string;
  readonly contributions: ReadonlyArray<FeatureUiContributionDeclaration>;
  readonly screens?: ReadonlyArray<PluginScreenDeclaration> | undefined;
  readonly artifacts: {
    readonly web?: BrowserUiPluginRelease["artifacts"]["web"] | undefined;
  };
  readonly providedServices?: ReadonlyArray<FeatureProvidedService> | undefined;
  readonly requiredServices?: ReadonlyArray<FeatureServiceDependency> | undefined;
  readonly optionalServices?: ReadonlyArray<FeatureServiceDependency> | undefined;
}

/** The local IDs of the screens whose live view the release's web remote must export. */
export const declaredScreenViews = (release: Pick<FeatureUiReleaseSource, "screens">) =>
  (release.screens ?? []).flatMap(({ localId, view }) => (view ? [localId] : []));

/** The browser composes only web-target services. Node and native targets stay on their hosts. */
function webServices<Service extends FeatureProvidedService>(
  services: ReadonlyArray<Service> | undefined,
) {
  const web = services?.filter(({ token }) => token.target === "web") ?? [];
  return web.length === 0 ? undefined : web;
}

/**
 * Builds the browser release for a feature the caller has already admitted. Returns undefined
 * when there is nothing to register. Throws when any declared kind cannot be registered, so a
 * release never loads with a silently missing contribution.
 */
export function projectFeatureUiRelease(
  release: FeatureUiReleaseSource,
): BrowserUiPluginRelease | undefined {
  const providedServices = webServices(release.providedServices);
  const requiredServices = webServices(release.requiredServices);
  const optionalServices = webServices(release.optionalServices);
  const views = declaredScreenViews(release);
  if (
    release.contributions.length === 0 &&
    views.length === 0 &&
    !providedServices &&
    !requiredServices &&
    !optionalServices
  )
    return undefined;
  const web = release.artifacts.web;
  if (web === undefined) throw new Error("Browser contributions require a browser artifact.");
  validateFeatureUiContributions(release.pluginId, release.contributions);
  const unsupported = new Set<string>();
  const contributions: BrowserUiContributionDeclaration[] = [];
  for (const contribution of release.contributions) {
    const projected = projectBrowserUiContribution(contribution);
    if (projected === undefined) unsupported.add(contribution.kind);
    else contributions.push(projected);
  }
  if (unsupported.size > 0)
    throw new Error(
      `Feature '${release.pluginId}' declares browser contributions this host cannot register: ${[...unsupported].join(", ")}.`,
    );
  return decodeBrowserRelease({
    format: 1,
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    reactVersion: release.reactVersion,
    contributions,
    ...(views.length > 0 && { views }),
    artifacts: { web: { entry: web.entry, expose: web.expose } },
    ...(providedServices && { providedServices }),
    ...(requiredServices && { requiredServices }),
    ...(optionalServices && { optionalServices }),
  });
}

const decodeBrowserRelease = Schema.decodeUnknownSync(BrowserUiPluginRelease, {
  onExcessProperty: "error",
});
