import { PluginSettingsFields } from "@t3tools/contracts/pluginCatalog";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ProviderPreparationPresets } from "@t3tools/contracts/server";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { LocalId } from "./identifier.ts";

const Field = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_]*$/),
  Schema.isMaxLength(128),
);

export const ProviderPreparationDeclaration = Schema.Struct({
  localId: LocalId,
  version: Schema.Literals(["1", "2"]),
  settings: Schema.optionalKey(
    PluginSettingsFields.check(
      Schema.makeFilter(
        (fields) =>
          new Set(fields.map(({ key }) => key)).size === fields.length &&
          fields.every(
            (field) =>
              field.type !== "list" ||
              (new Set(field.fields.map(({ key }) => key)).size === field.fields.length &&
                field.fields.some(
                  ({ key, type }) => type === "text" && key === field.displayNameField,
                )),
          ),
        { message: "Use unique setting keys and a text field for each row name." },
      ),
    ),
  ),
  driverKinds: Schema.NonEmptyArray(ProviderDriverKind).check(Schema.isMaxLength(32)),
  /** Run only for instances that select this plugin via T3CODE_PROVIDER_PREPARATION. */
  optIn: Schema.Literal(true),
  /** Require a server-published preset, stored with the plugin as a single selection. */
  presets: Schema.optionalKey(Schema.Literal(true)),
  order: Schema.Int.check(Schema.isBetween({ minimum: -10_000, maximum: 10_000 })),
  configFields: Schema.Array(Field).check(Schema.isMaxLength(32)),
  environmentNames: Schema.Array(ProviderInstanceEnvironmentVariableName).check(
    Schema.isMaxLength(64),
  ),
}).check(
  Schema.makeFilter(
    (declaration) =>
      !declaration.settings ||
      (declaration.version === "2" &&
        Boolean(declaration.presets) ===
          declaration.settings.some((field) => field.type === "list")),
    { message: "Settings require version 2 and list settings supply presets." },
  ),
);
export type ProviderPreparationDeclaration = typeof ProviderPreparationDeclaration.Type;

const CatalogText = Schema.NonEmptyString.check(
  Schema.isTrimmed(),
  Schema.isMaxLength(256),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
);

export const ProviderPreparationPatch = Schema.Struct({
  /** Values use the driver's decoded setting types; the host validates them before launch. */
  config: Schema.Record(Field, Schema.Json),
  environment: Schema.Array(
    Schema.Struct({
      name: ProviderInstanceEnvironmentVariableName,
      value: Schema.String.check(Schema.isMaxLength(32_768)),
      sensitive: Schema.Boolean,
    }),
  ).check(Schema.isMaxLength(64)),
  /** The selected endpoint supplies the exact model IDs. Positions are one-based. */
  catalog: Schema.optionalKey(
    Schema.Struct({
      endpoint: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 })),
      models: Schema.NonEmptyArray(CatalogText),
      /** Optional [model ID, public display name] pairs. These never add selectable IDs. */
      displayNames: Schema.optionalKey(Schema.Array(Schema.Tuple([CatalogText, CatalogText]))),
    }),
  ),
  /** Change when external resources alter which native conversations remain compatible. */
  continuationKey: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
}).check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 65_536,
    { message: "Provider preparation exceeds its encoded byte limit." },
  ),
);
export type ProviderPreparationPatch = typeof ProviderPreparationPatch.Type;

export type ProviderPreparationValues = Readonly<Record<string, string | number | boolean>>;

export interface ProviderPreparationSettings {
  readonly values: ProviderPreparationValues;
  readonly row?: ProviderPreparationValues;
}

export interface ProviderPreparationSettingsHooks {
  readonly importNotice?: string;
  /** Only called before the first save. IDs preserve existing account selections. */
  readonly importRows?: (
    stateDir: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly id: string; readonly values: ProviderPreparationValues }>,
    string,
    FileSystem.FileSystem | Path.Path
  >;
  /** Return only a public validation message, never the input. */
  readonly validate?: (settings: ProviderPreparationSettings) => string | undefined;
  readonly test?: (
    settings: ProviderPreparationSettings,
  ) => Effect.Effect<{ readonly ok: boolean; readonly message: string }, string>;
}

export interface ProviderPreparationRequest {
  /** Server only. Secrets are resolved for the selected row at preparation time. */
  readonly settings?: ProviderPreparationSettings;
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly presetId?: string;
  /** Only declared, non-secret settings are visible. Saved settings are never changed. */
  readonly config: Readonly<Record<string, Schema.Json>>;
  /** Only declared, non-sensitive instance variables are visible; ambient values are excluded. */
  readonly environment: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export interface ProviderPreparationImplementation<R = never> {
  readonly declaration: ProviderPreparationDeclaration;
  readonly settings?: ProviderPreparationSettingsHooks;
  /** Called once at server startup. Only publish identifiers and labels safe for all clients. */
  readonly listPresets?: (input: {
    readonly stateDir: string;
  }) => Effect.Effect<ProviderPreparationPresets, string, FileSystem.FileSystem | Path.Path>;
  /**
   * Launch resources live until retirement or failure. For catalog providers, an explicit model
   * refresh repeats preparation in a temporary scope and accepts only catalog content changes.
   */
  readonly prepare: (
    request: ProviderPreparationRequest,
  ) => Effect.Effect<ProviderPreparationPatch, string, R | Scope.Scope>;
}
