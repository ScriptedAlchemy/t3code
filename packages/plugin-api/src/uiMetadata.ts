import * as Schema from "effect/Schema";

import { FeatureProvidedService, FeatureServiceDependency } from "./featureServices.ts";

import { Identifier, LocalId, PluginId } from "./identifier.ts";
import { ProviderPluginRelease } from "./release.ts";

export const UI_PLUGIN_API_VERSION = "1";

const ContributionId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*(?:\/[a-zA-Z][a-zA-Z0-9._-]*){2,}$/),
);
const orderFields = {
  localId: LocalId,
  order: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  before: Schema.optionalKey(Schema.Array(ContributionId)),
  after: Schema.optionalKey(Schema.Array(ContributionId)),
};

export const BrowserNavigationDenyDeclaration = Schema.Struct({
  ...orderFields,
  kind: Schema.Literal("browser.navigation.deny"),
  origins: Schema.NonEmptyArray(Schema.String.check(Schema.isMaxLength(512))).check(
    Schema.isMaxLength(64),
  ),
});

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

export const UiCommandShortcut = Schema.Struct({
  code: Schema.String.check(Schema.isPattern(/^(?:Key[A-Z]|Digit[0-9])$/)),
  shift: Schema.Boolean,
  alt: Schema.Boolean,
});
export type UiCommandShortcut = typeof UiCommandShortcut.Type;

export const uiCommandFields = {
  kind: Schema.Literal("command"),
  title: pageTitle,
  scope: Schema.Literals(["environment", "project", "thread", "composer"]),
  searchTerms: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(Schema.isMaxLength(24)),
  ),
  shortcut: Schema.optionalKey(UiCommandShortcut),
};

export const SidebarCollectionField = Schema.Literals(["visibility", "order"]);
export type SidebarCollectionField = typeof SidebarCollectionField.Type;
export const sidebarCollectionFields = Schema.NonEmptyArray(SidebarCollectionField).check(
  Schema.isMaxLength(2),
  Schema.isUnique(),
);

export const settingsPageFields = {
  title: pageTitle,
  searchTerms: Schema.optionalKey(pageTerms),
  fields: Schema.optionalKey(Schema.Array(PluginSettingField).check(Schema.isMaxLength(64))),
};

export const UiContributionDeclaration = Schema.Union([
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("pull-request.code-view"),
    label: Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literals(["toolbar", "decorator", "composer.editor", "composer.drafts"]),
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
  Schema.Struct({ ...orderFields, kind: Schema.Literal("navigation.page"), title: pageTitle }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("workspace.panel"),
    title: Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(120)),
  }),
]);
export type UiContributionDeclaration = typeof UiContributionDeclaration.Type;

export const UiViewName = Schema.Literals([
  "timeline.message",
  "timeline.actions",
  "sidebar.thread",
  "thread.details",
  "file.preview",
  "file.preview.actions",
  "thread.linked-items",
  "settings.section",
]);
export type UiViewName = typeof UiViewName.Type;

export const UiViewKind = Schema.Literals([
  "view.contribution",
  "view.decorator",
  "view.replacement",
]);
export type UiViewKind = typeof UiViewKind.Type;

export const UiContextCodecDeclaration = Schema.Struct({
  ...orderFields,
  kind: Schema.Literal("composer.context.codec"),
  schemaVersion: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const COMPOSER_LAYOUT_SLOTS = [
  "editor",
  "attachments",
  "context-items",
  "toolbar",
  "model-controls",
  "submit-controls",
  "footer",
] as const;
export type ComposerLayoutSlot = (typeof COMPOSER_LAYOUT_SLOTS)[number];

export const ComposerIntentField = Schema.Literals(["text", "dispatchMode"]);
export type ComposerIntentField = typeof ComposerIntentField.Type;

export const ComposerLayoutDeclaration = Schema.Struct({
  ...orderFields,
  kind: Schema.Literal("composer.layout"),
  slots: Schema.Array(Schema.Literals(COMPOSER_LAYOUT_SLOTS)).check(
    Schema.isBetweenLength(COMPOSER_LAYOUT_SLOTS.length, COMPOSER_LAYOUT_SLOTS.length),
    Schema.isUnique(),
  ),
});

export const ComposerPrepareDeclaration = Schema.Struct({
  ...orderFields,
  kind: Schema.Literal("composer.intent.prepare"),
  fields: Schema.NonEmptyArray(ComposerIntentField).check(Schema.isMaxLength(2), Schema.isUnique()),
  required: Schema.optionalKey(Schema.Boolean),
});

/**
 * Feature kinds the browser can register. The installed web-only format accepts origin denies
 * alongside the original UI kinds. Other feature kinds require their own manifest format.
 */
export const BrowserUiContributionDeclaration = Schema.Union([
  ...UiContributionDeclaration.members,
  Schema.Struct({ ...orderFields, kind: UiViewKind, surface: UiViewName }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literals(["search.source", "browser.toolbar", "browser.menu", "browser.panel"]),
  }),
  BrowserNavigationDenyDeclaration,
  UiContextCodecDeclaration,
  Schema.Struct({ ...orderFields, kind: Schema.Literal("settings.page"), ...settingsPageFields }),
  Schema.Struct({ ...orderFields, ...uiCommandFields }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("sidebar.collection"),
    fields: sidebarCollectionFields,
  }),
  ComposerLayoutDeclaration,
  ComposerPrepareDeclaration,
]);
export type BrowserUiContributionDeclaration = typeof BrowserUiContributionDeclaration.Type;

export const BROWSER_UI_CONTRIBUTION_KINDS: ReadonlySet<string> = new Set([
  "pull-request.code-view",
  "toolbar",
  "decorator",
  "composer.editor",
  "composer.drafts",
  "replacement",
  "composer.intent.validate",
  "composer.layout",
  "composer.intent.prepare",
  "navigation.page",
  "workspace.panel",
  ...UiViewKind.literals,
  "search.source",
  "composer.context.codec",
  "browser.toolbar",
  "browser.menu",
  "browser.panel",
  "browser.navigation.deny",
  "settings.page",
  "command",
  "sidebar.collection",
] satisfies ReadonlyArray<BrowserUiContributionDeclaration["kind"]>);

export const UiPluginRelease = Schema.Struct({
  format: Schema.Literal(1),
  pluginId: PluginId,
  releaseId: Identifier,
  hostApiVersion: Identifier,
  reactVersion: Identifier,
  contributions: Schema.Array(UiContributionDeclaration),
  artifacts: Schema.Struct({ web: ProviderPluginRelease.fields.artifacts.fields.web }),
  /** Web-target services only. A release needs a contribution or a service. */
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

export const BrowserUiPluginRelease = Schema.Struct({
  ...UiPluginRelease.fields,
  contributions: Schema.Array(BrowserUiContributionDeclaration),
});
export type BrowserUiPluginRelease = typeof BrowserUiPluginRelease.Type;

export const UiPluginSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(Schema.Struct({ enabled: Schema.Boolean, release: UiPluginRelease })),
  selectedLayout: Schema.optionalKey(ContributionId),
  selectedReplacement: Schema.optionalKey(ContributionId),
  selectedEditor: Schema.optionalKey(ContributionId),
  selectedViews: Schema.optionalKey(Schema.Record(UiViewName, Schema.optionalKey(ContributionId))),
});
export type UiPluginSelection = typeof UiPluginSelection.Type;

export const BrowserUiPluginSelection = Schema.Struct({
  ...UiPluginSelection.fields,
  plugins: Schema.Array(
    Schema.Struct({ enabled: Schema.Boolean, release: BrowserUiPluginRelease }),
  ),
});
export type BrowserUiPluginSelection = typeof BrowserUiPluginSelection.Type;

const decodeSelection = Schema.decodeUnknownSync(UiPluginSelection);
const decodeBrowserSelection = Schema.decodeUnknownSync(BrowserUiPluginSelection);
export const uiContributionId = (pluginId: string, localId: string) => `${pluginId}/${localId}`;

/** Decodes a UI-only selection. Feature-only browser kinds are refused here. */
export function decodeUiPluginSelection(input: unknown): UiPluginSelection {
  return validateSelection(decodeSelection(input));
}

/** Decodes the merged browser selection after feature releases were projected by the server. */
export function decodeBrowserUiPluginSelection(input: unknown): BrowserUiPluginSelection {
  const selection = validateSelection(decodeBrowserSelection(input));
  const { selectedViews, ...rest } = selection;
  if (selectedViews === undefined) return selection;
  const declarations = new Map(
    selection.plugins.flatMap(({ enabled, release }) =>
      enabled
        ? release.contributions.map(
            (entry) => [uiContributionId(release.pluginId, entry.localId), entry] as const,
          )
        : [],
    ),
  );
  const validViews = Object.fromEntries(
    Object.entries(selectedViews).filter(([surface, id]) => {
      const entry = id === undefined ? undefined : declarations.get(id);
      return entry?.kind === "view.replacement" && entry.surface === surface;
    }),
  );
  return { ...rest, selectedViews: validViews };
}

function validateSelection<Selection extends BrowserUiPluginSelection>(
  selection: Selection,
): Selection {
  const plugins = new Set<string>();
  for (const { release } of selection.plugins) {
    if (plugins.has(release.pluginId))
      throw new Error(`UI plugin '${release.pluginId}' has more than one selected release.`);
    plugins.add(release.pluginId);
    const services = [
      ...(release.providedServices ?? []),
      ...(release.requiredServices ?? []),
      ...(release.optionalServices ?? []),
    ];
    if (release.contributions.length === 0 && services.length === 0)
      throw new Error(`UI plugin '${release.pluginId}' declares no contribution or service.`);
    if (services.some(({ token }) => token.target !== "web"))
      throw new Error(`UI plugin '${release.pluginId}' declares a service for another target.`);
    const localIds = new Set<string>();
    for (const contribution of release.contributions) {
      if (localIds.has(contribution.localId))
        throw new Error(
          `UI contribution '${uiContributionId(release.pluginId, contribution.localId)}' is duplicated.`,
        );
      localIds.add(contribution.localId);
      if (
        contribution.kind === "settings.page" &&
        contribution.fields !== undefined &&
        new Set(contribution.fields.map((field) => field.id)).size !== contribution.fields.length
      )
        throw new Error("Duplicate field ID on a plugin settings page.");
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
  // Stale selections must fall back to the built-in composer so the app can still start.
  const declares = (kind: "replacement" | "composer.editor", id: string | undefined) =>
    id !== undefined &&
    selection.plugins.some(
      ({ enabled, release }) =>
        enabled &&
        release.contributions.some(
          (entry) =>
            entry.kind === kind && uiContributionId(release.pluginId, entry.localId) === id,
        ),
    );
  const { selectedReplacement, selectedEditor, ...rest } = selection;
  const keepReplacement = declares("replacement", selectedReplacement);
  const keepEditor = declares("composer.editor", selectedEditor);
  if ((keepReplacement || !selectedReplacement) && (keepEditor || !selectedEditor))
    return selection;
  return {
    ...rest,
    ...(keepReplacement ? { selectedReplacement } : {}),
    ...(keepEditor ? { selectedEditor } : {}),
  } as Selection;
}

const MAX_DENIED_ORIGINS = 1024;

/**
 * Compiles the deny-only origin rules of the enabled releases once, so each host evaluates a
 * destination locally. Rules apply before a remote loads and survive its activation failure.
 */
export interface BrowserOriginPolicy {
  readonly active: boolean;
  /** The host has a feature selection it cannot read, so it denies every reachable address. */
  readonly unavailable: boolean;
  readonly origins: ReadonlyArray<string>;
  readonly denies: (url: string | null | undefined) => boolean;
}

export function compileBrowserOriginPolicy(
  plugins: ReadonlyArray<{
    readonly enabled: boolean;
    readonly release: {
      readonly contributions: ReadonlyArray<{
        readonly kind: string;
        readonly origins?: ReadonlyArray<string>;
      }>;
    };
  }>,
): BrowserOriginPolicy {
  const origins = new Set<string>();
  for (const { enabled, release } of plugins) {
    if (!enabled) continue;
    for (const contribution of release.contributions) {
      if (contribution.kind !== "browser.navigation.deny") continue;
      for (const origin of contribution.origins ?? []) {
        const parsed = URL.parse(origin);
        if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.origin !== origin)
          throw new Error("A browser navigation rule needs a canonical HTTP(S) origin.");
        origins.add(origin);
      }
      if (origins.size > MAX_DENIED_ORIGINS)
        throw new Error("The distribution exceeds the browser navigation origin limit.");
    }
  }
  return Object.freeze({
    active: origins.size !== 0,
    unavailable: false,
    origins: [...origins],
    denies: (url: string | null | undefined) => {
      if (origins.size === 0 || !url) return false;
      const origin = URL.parse(url)?.origin;
      return origin !== undefined && origins.has(origin);
    },
  });
}

export interface UiHostCompatibility {
  readonly hostApiVersion: string;
  readonly reactVersion: string;
}

export function validateUiReleaseCompatibility(
  release: BrowserUiPluginRelease,
  host: UiHostCompatibility,
): void {
  if (release.hostApiVersion !== host.hostApiVersion)
    throw new Error(`UI plugin '${release.pluginId}' requires a different UI API version.`);
  if (release.reactVersion !== host.reactVersion)
    throw new Error(`UI plugin '${release.pluginId}' requires a different React version.`);
}
