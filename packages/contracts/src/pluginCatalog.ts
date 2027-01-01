import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PluginOperationInput } from "./plugins.ts";
import { LocalProviderInstallPointer } from "./desktopBootstrap.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { SecretReference } from "./secretReference.ts";

const PluginId = PluginOperationInput.fields.pluginId;
const Sha256 = LocalProviderInstallPointer.fields.lockSha256;
const RegistryUrl = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));

export const PluginIntelligenceCapability = Schema.Literals(["code"]);
export type PluginIntelligenceCapability = typeof PluginIntelligenceCapability.Type;

export const PluginKind = Schema.Literals(["provider", "feature"]);
export type PluginKind = typeof PluginKind.Type;

export const PluginRegistryId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type PluginRegistryId = typeof PluginRegistryId.Type;

export const PluginRegistryStatus = Schema.Struct({
  id: PluginRegistryId,
  name: Schema.String,
  /** Empty for the catalog in the host's launch environment, which has no address. */
  url: Schema.String,
  /** Set by the server for its configured registry. A registry cannot claim it. */
  official: Schema.Boolean,
  enabled: Schema.Boolean,
  readOnly: Schema.Boolean,
  /** Why the last read failed. Other registries are unaffected. */
  problem: Schema.optionalKey(Schema.String),
});
export type PluginRegistryStatus = typeof PluginRegistryStatus.Type;

export const PluginInstallSource = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("registry"),
    name: Schema.String,
    url: Schema.String,
    /** The registry is gone or turned off, so this plugin gets no updates. */
    detached: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ type: Schema.Literal("url"), url: Schema.String }),
  Schema.Struct({ type: Schema.Literal("local") }),
]);
export type PluginInstallSource = typeof PluginInstallSource.Type;

export const PluginInstalledRelease = Schema.Struct({
  releaseId: Schema.String,
  /** Absent for a provider added by URL, whose publisher can change the code. */
  digest: Schema.optionalKey(Sha256),
  enabled: Schema.Boolean,
  unavailable: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(PluginInstallSource),
});
export type PluginInstalledRelease = typeof PluginInstalledRelease.Type;

export const PluginAvailableRelease = Schema.Struct({
  releaseId: Schema.String,
  digest: Sha256,
  /** Why this release cannot run on this host. Installing it fails with the same message. */
  problem: Schema.optionalKey(Schema.String),
});
export type PluginAvailableRelease = typeof PluginAvailableRelease.Type;

const pluginPresentation = {
  pluginId: PluginId,
  kind: PluginKind,
  title: Schema.String,
  description: Schema.String,
  publisher: Schema.optionalKey(Schema.String),
  homepage: Schema.optionalKey(Schema.String),
  /** A square SVG or PNG as a data URL, so that showing it asks no other host. Clients round it. */
  icon: Schema.optionalKey(Schema.String),
};

/**
 * One plugin from one source. Two registries that list the same plugin give two rows, and only the
 * row it was installed from has `installed`.
 */
export const PluginCatalogEntry = Schema.Struct({
  ...pluginPresentation,
  registryId: Schema.optionalKey(PluginRegistryId),
  installed: Schema.optionalKey(PluginInstalledRelease),
  available: Schema.optionalKey(PluginAvailableRelease),
  /** `digest-changed`: the registry replaced the files of the installed release. Warn; do not offer it as an update. */
  update: Schema.Literals(["none", "available", "digest-changed"]),
  usedBy: Schema.Array(Schema.Struct({ instanceId: ProviderInstanceId, name: Schema.String })),
  hasSettings: Schema.Boolean,
  /** The installed release declares native input, so its page manages this Mac's access. */
  nativeInput: Schema.optionalKey(Schema.Literal(true)),
  /** Installed declarations, including native reads this release can enrich after activation. */
  agentTools: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: TrimmedNonEmptyString,
        title: TrimmedNonEmptyString,
        access: Schema.Literals(["read", "command"]),
        native: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
  ),
  intelligence: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        capability: PluginIntelligenceCapability,
        selected: Schema.Boolean,
        overridden: Schema.Boolean,
      }),
    ),
  ),
  /** Composer editors this plugin provides, by the ID that `setComposerEditor` takes. */
  composerEditors: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: TrimmedNonEmptyString, selected: Schema.Boolean })),
  ),
  /** Composer footers this plugin provides, by the ID that `setComposerFooter` takes. */
  composerFooters: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: TrimmedNonEmptyString, selected: Schema.Boolean })),
  ),
  /** The installed plugin comes from a new source. It does not run until `allowAccounts` answers this. */
  accountRequest: Schema.optionalKey(
    Schema.Struct({
      source: Schema.String,
      origin: Schema.Literals(["registry", "url", "local", "unknown"]),
      publisher: Schema.optionalKey(Schema.String),
      registry: Schema.optionalKey(Schema.String),
      url: Schema.optionalKey(Schema.String),
      accounts: Schema.Array(Schema.String),
      /** Where it came from when the user last let it use accounts. */
      previous: Schema.optionalKey(
        Schema.Struct({
          origin: Schema.Literals(["registry", "url", "local", "unknown"]),
          publisher: Schema.optionalKey(Schema.String),
          url: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
  /** The user allowed it since this server started without it. */
  startsAfterRestart: Schema.optionalKey(Schema.Literal(true)),
});
export type PluginCatalogEntry = typeof PluginCatalogEntry.Type;

const PluginKindFlags = Schema.Struct({ provider: Schema.Boolean, feature: Schema.Boolean });

export const PluginCatalog = Schema.Struct({
  registries: Schema.Array(PluginRegistryStatus),
  plugins: Schema.Array(PluginCatalogEntry),
  /** True when a restart is still needed to apply the saved selection. */
  restartRequired: Schema.Boolean,
  intelligenceProblem: Schema.optionalKey(
    Schema.Struct({ message: Schema.String, canReset: Schema.Boolean }),
  ),
  canRollback: PluginKindFlags,
  /** An environment variable replaces the saved selection, so changes are refused. */
  overridden: PluginKindFlags,
});
export type PluginCatalog = typeof PluginCatalog.Type;

export const PluginListInput = Schema.Struct({
  /** Read every registry again instead of answering from the last read. */
  refresh: Schema.optionalKey(Schema.Boolean),
});
export type PluginListInput = typeof PluginListInput.Type;

/** Clients name a plugin by registry and ID. They never send an artifact URL or a digest. */
export const PluginChangeInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("install"),
    registryId: PluginRegistryId,
    pluginId: PluginId,
  }),
  Schema.Struct({ action: Schema.Literal("addUrl"), url: RegistryUrl }),
  Schema.Struct({ action: Schema.Literal("enable"), pluginId: PluginId }),
  Schema.Struct({ action: Schema.Literal("disable"), pluginId: PluginId }),
  Schema.Struct({ action: Schema.Literal("uninstall"), pluginId: PluginId }),
  /** `source` repeats the `accountRequest` the user was shown. */
  Schema.Struct({
    action: Schema.Literal("allowAccounts"),
    pluginId: PluginId,
    source: Schema.String,
  }),
  Schema.Struct({ action: Schema.Literal("previewRollback"), kind: PluginKind }),
  Schema.Struct({
    action: Schema.Literal("rollback"),
    kind: PluginKind,
    revision: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("setIntelligencePlugin"),
    pluginId: PluginId,
    capability: PluginIntelligenceCapability,
    selected: Schema.Boolean,
  }),
  Schema.Struct({ action: Schema.Literal("resetInvalidIntelligence") }),
  /** Null restores the built-in editor. */
  Schema.Struct({
    action: Schema.Literal("setComposerEditor"),
    id: Schema.NullOr(TrimmedNonEmptyString),
  }),
  /** Null restores the built-in footer. */
  Schema.Struct({
    action: Schema.Literal("setComposerFooter"),
    id: Schema.NullOr(TrimmedNonEmptyString),
  }),
  Schema.Struct({ action: Schema.Literal("previewRegistry"), url: RegistryUrl }),
  Schema.Struct({ action: Schema.Literal("addRegistry"), url: RegistryUrl }),
  Schema.Struct({ action: Schema.Literal("removeRegistry"), id: PluginRegistryId }),
  Schema.Struct({
    action: Schema.Literal("setRegistryEnabled"),
    id: PluginRegistryId,
    enabled: Schema.Boolean,
  }),
]);
export type PluginChangeInput = typeof PluginChangeInput.Type;

export const PluginRegistryPreview = Schema.Struct({
  name: Schema.String,
  url: Schema.String,
  plugins: Schema.Array(
    Schema.Struct({ ...pluginPresentation, available: PluginAvailableRelease }),
  ),
});
export type PluginRegistryPreview = typeof PluginRegistryPreview.Type;

export const PluginChangeResult = Schema.Struct({
  ...PluginCatalog.fields,
  /** Something else this change did that the user must know. Written for users. */
  notice: Schema.optionalKey(Schema.String),
  /** Present only for `previewRegistry`, which saves nothing. */
  preview: Schema.optionalKey(PluginRegistryPreview),
  rollback: Schema.optionalKey(
    Schema.Struct({
      revision: Schema.String,
      plugins: Schema.Array(
        Schema.Struct({
          pluginId: PluginId,
          releaseId: Schema.String,
          enabled: Schema.Boolean,
          digest: Schema.optionalKey(Sha256),
        }),
      ),
      selectedEditor: Schema.optionalKey(Schema.String),
      selectedReplacement: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type PluginChangeResult = typeof PluginChangeResult.Type;

/** `message` is written for users. */
export class PluginCatalogError extends Schema.TaggedError<PluginCatalogError>()(
  "PluginCatalogError",
  { message: Schema.String },
) {}

const SettingsKey = Schema.String.check(
  Schema.isPattern(/^(?!(?:constructor|prototype)$)[A-Za-z][A-Za-z0-9_]*$/),
  Schema.isMaxLength(64),
);
const SettingsLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const settingsFieldBase = {
  key: SettingsKey,
  label: SettingsLabel,
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
};
const placeholder = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024)));
const required = Schema.optionalKey(Schema.Boolean);

export const PluginSettingsScalarField = Schema.Union([
  Schema.Struct({
    ...settingsFieldBase,
    type: Schema.Literal("text"),
    placeholder,
    required,
    multiline: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    ...settingsFieldBase,
    type: Schema.Literal("number"),
    minimum: Schema.optionalKey(Schema.Finite),
    maximum: Schema.optionalKey(Schema.Finite),
    required,
  }),
  Schema.Struct({ ...settingsFieldBase, type: Schema.Literal("boolean") }),
  Schema.Struct({ ...settingsFieldBase, type: Schema.Literal("secret"), placeholder, required }),
]);
export type PluginSettingsScalarField = typeof PluginSettingsScalarField.Type;

export const PluginSettingsField = Schema.Union([
  ...PluginSettingsScalarField.members,
  Schema.Struct({
    ...settingsFieldBase,
    type: Schema.Literal("list"),
    /** The text field that names a row. */
    displayNameField: SettingsKey,
    fields: Schema.NonEmptyArray(PluginSettingsScalarField).check(Schema.isMaxLength(32)),
    /** The plugin can check a row through the `test` action. */
    testable: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type PluginSettingsField = typeof PluginSettingsField.Type;

/** What a plugin release declares. Keys are unique within the release and within a list. */
export const PluginSettingsFields = Schema.Array(PluginSettingsField).check(Schema.isMaxLength(32));
export type PluginSettingsFields = typeof PluginSettingsFields.Type;

export const PluginSettingsRowId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

/** A saved secret is only ever reported as saved, or as the reference it is read from. */
export const PluginSettingsValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Struct({ saved: Schema.Boolean }),
  SecretReference,
]);
export type PluginSettingsValue = typeof PluginSettingsValue.Type;

export const MAX_PLUGIN_SETTINGS_TEXT_LENGTH = 16_384;
const SettingsText = Schema.String.check(Schema.isMaxLength(MAX_PLUGIN_SETTINGS_TEXT_LENGTH));
/** A string sets a text field or a secret, a reference sets a secret, and null clears the field. */
export const PluginSettingsInputValue = Schema.Union([
  SettingsText,
  Schema.Finite,
  Schema.Boolean,
  SecretReference,
  Schema.Null,
]);
export type PluginSettingsInputValue = typeof PluginSettingsInputValue.Type;
const InputValues = Schema.Record(SettingsKey, PluginSettingsInputValue);

export const PluginSettingsReadInput = Schema.Struct({ pluginId: PluginId });
export type PluginSettingsReadInput = typeof PluginSettingsReadInput.Type;

export const PluginSettings = Schema.Struct({
  pluginId: PluginId,
  fields: PluginSettingsFields,
  values: Schema.Record(Schema.String, PluginSettingsValue),
  lists: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        rowId: PluginSettingsRowId,
        values: Schema.Record(Schema.String, PluginSettingsValue),
      }),
    ),
  ),
});
export type PluginSettings = typeof PluginSettings.Type;

export const PluginSettingsChangeInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("set"),
    pluginId: PluginId,
    key: SettingsKey,
    value: PluginSettingsInputValue,
  }),
  Schema.Struct({
    action: Schema.Literal("addRow"),
    pluginId: PluginId,
    list: SettingsKey,
    values: InputValues,
  }),
  /** Fields left out of `values` keep what is saved. */
  Schema.Struct({
    action: Schema.Literal("updateRow"),
    pluginId: PluginId,
    list: SettingsKey,
    rowId: PluginSettingsRowId,
    values: InputValues,
  }),
  Schema.Struct({
    action: Schema.Literal("removeRow"),
    pluginId: PluginId,
    list: SettingsKey,
    rowId: PluginSettingsRowId,
  }),
  Schema.Struct({
    action: Schema.Literal("test"),
    pluginId: PluginId,
    rowId: PluginSettingsRowId,
  }),
]);
export type PluginSettingsChangeInput = typeof PluginSettingsChangeInput.Type;

export const PluginSettingsChangeResult = Schema.Struct({
  ...PluginSettings.fields,
  /** The row that `addRow` created. */
  rowId: Schema.optionalKey(PluginSettingsRowId),
  /** Present only for `test`, which saves nothing. */
  test: Schema.optionalKey(
    Schema.Struct({
      ok: Schema.Boolean,
      message: Schema.String,
      details: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type PluginSettingsChangeResult = typeof PluginSettingsChangeResult.Type;

/** `message` is written for users. */
export class PluginSettingsError extends Schema.TaggedError<PluginSettingsError>()(
  "PluginSettingsError",
  { message: Schema.String },
) {}
