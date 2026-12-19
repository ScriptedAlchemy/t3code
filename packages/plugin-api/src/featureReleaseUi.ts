import * as Schema from "effect/Schema";

import {
  BrowserUiPluginRelease,
  UiContributionDeclaration,
  UiContextCodecDeclaration,
  UiViewName,
  uiContributionId,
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

const UiCommandShortcut = Schema.Struct({
  code: Schema.String.check(Schema.isPattern(/^(?:Key[A-Z]|Digit[0-9])$/)),
  shift: Schema.Boolean,
  alt: Schema.Boolean,
});

const uiCommandFields = {
  kind: Schema.Literal("command"),
  title: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(120)),
  scope: Schema.Literals(["environment", "project", "thread", "composer"]),
  searchTerms: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(Schema.isMaxLength(24)),
  ),
  shortcut: Schema.optionalKey(UiCommandShortcut),
};

const UiViewKind = Schema.Literals(["view.contribution", "view.decorator", "view.replacement"]);

const ComposerIntentField = Schema.Literals(["text", "dispatchMode"]);
const SidebarCollectionField = Schema.Literals(["visibility", "order"]);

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
  scopes: Schema.NonEmptyArray(Schema.Literals(["environment", "project"])).check(
    Schema.isUnique(),
  ),
};
const PluginSettingField = Schema.Union([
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
const pageFields = { ...orderFields, title: pageTitle, searchTerms: Schema.optionalKey(pageTerms) };
const COMPOSER_LAYOUT_SLOTS = [
  "editor",
  "attachments",
  "context-items",
  "toolbar",
  "model-controls",
  "submit-controls",
  "footer",
] as const;

export const FeatureUiContributionDeclaration = Schema.Union([
  ...UiContributionDeclaration.members,
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("sidebar.collection"),
    fields: Schema.NonEmptyArray(SidebarCollectionField).check(
      Schema.isMaxLength(2),
      Schema.isUnique(),
    ),
  }),
  Schema.Struct({ ...orderFields, kind: UiViewKind, surface: UiViewName }),
  Schema.Struct({ ...orderFields, ...uiCommandFields }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("composer.layout"),
    slots: Schema.Array(Schema.Literals(COMPOSER_LAYOUT_SLOTS)),
  }),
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
 * host cannot register that kind. Host-only fields such as page search terms are omitted.
 */
export function projectBrowserUiContribution(
  contribution: FeatureUiContributionDeclaration,
): BrowserUiContributionDeclaration | undefined {
  switch (contribution.kind) {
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
    case "composer.intent.validate":
      return {
        ...ordering(contribution),
        kind: contribution.kind,
        ...(contribution.required !== undefined && { required: contribution.required }),
      };
    case "navigation.page":
    case "workspace.panel":
      return { ...ordering(contribution), kind: contribution.kind, title: contribution.title };
    case "view.contribution":
      return { ...ordering(contribution), kind: contribution.kind, surface: contribution.surface };
    case "composer.context.codec":
      return {
        ...ordering(contribution),
        kind: contribution.kind,
        schemaVersion: contribution.schemaVersion,
      };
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
  readonly artifacts: {
    readonly web?: BrowserUiPluginRelease["artifacts"]["web"] | undefined;
  };
}

/**
 * Builds the browser release for a feature the caller has already admitted. Returns undefined
 * when there is nothing to register. Throws when any declared kind cannot be registered, so a
 * release never loads with a silently missing contribution.
 */
export function projectFeatureUiRelease(
  release: FeatureUiReleaseSource,
): BrowserUiPluginRelease | undefined {
  if (release.contributions.length === 0) return undefined;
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
    artifacts: { web: { entry: web.entry, expose: web.expose } },
  });
}

const decodeBrowserRelease = Schema.decodeUnknownSync(BrowserUiPluginRelease, {
  onExcessProperty: "error",
});
