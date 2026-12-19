import * as Schema from "effect/Schema";

import { SecretProviderKind } from "./settings.ts";

const Label = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(128));

/** These fields are public configuration, never vault login credentials. */
export const SecretProviderConfigField = Schema.Struct({
  key: Schema.String.check(
    Schema.isPattern(/^(?!(?:constructor|prototype)$)[A-Za-z][A-Za-z0-9_]*$/),
    Schema.isMaxLength(64),
  ),
  label: Label,
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  placeholder: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
  required: Schema.Boolean,
  maxLength: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(4096)),
});
export type SecretProviderConfigField = typeof SecretProviderConfigField.Type;

export const SecretProviderPresentation = Schema.Struct({
  kind: SecretProviderKind,
  label: Label,
  referencePlaceholder: Schema.String.check(Schema.isMaxLength(1024)),
  invalidReferenceMessage: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024)),
  configFields: Schema.Array(SecretProviderConfigField).check(Schema.isMaxLength(16)),
});
export type SecretProviderPresentation = typeof SecretProviderPresentation.Type;

export const SecretProviderDescriptor = Schema.Struct({
  ...SecretProviderPresentation.fields,
  available: Schema.Boolean,
});
export type SecretProviderDescriptor = typeof SecretProviderDescriptor.Type;
