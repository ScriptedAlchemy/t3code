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

export const SecretProviderCapability = Schema.Literals(["status", "unlock", "interactiveRead"]);
export type SecretProviderCapability = typeof SecretProviderCapability.Type;

export const SecretProviderUnavailableReason = Schema.Literals([
  "configuration",
  "executable",
  "version",
  "account",
  "interaction",
  "failed",
]);
export type SecretProviderUnavailableReason = typeof SecretProviderUnavailableReason.Type;

export const SecretProviderStatus = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ready") }),
  Schema.Struct({ status: Schema.Literal("locked") }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: SecretProviderUnavailableReason,
  }),
]);
export type SecretProviderStatus = typeof SecretProviderStatus.Type;

export const SecretProviderUnlockResult = Schema.Union([
  SecretProviderStatus,
  Schema.Struct({ status: Schema.Literal("cancelled") }),
]);
export type SecretProviderUnlockResult = typeof SecretProviderUnlockResult.Type;

export const SecretProviderPresentation = Schema.Struct({
  kind: SecretProviderKind,
  label: Label,
  referencePlaceholder: Schema.String.check(Schema.isMaxLength(1024)),
  invalidReferenceMessage: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024)),
  configFields: Schema.Array(SecretProviderConfigField).check(Schema.isMaxLength(16)),
  capabilities: Schema.optionalKey(
    Schema.Array(SecretProviderCapability).check(Schema.isMaxLength(3)),
  ),
});
export type SecretProviderPresentation = typeof SecretProviderPresentation.Type;

export const SecretProviderDescriptor = Schema.Struct({
  ...SecretProviderPresentation.fields,
  available: Schema.Boolean,
});
export type SecretProviderDescriptor = typeof SecretProviderDescriptor.Type;
