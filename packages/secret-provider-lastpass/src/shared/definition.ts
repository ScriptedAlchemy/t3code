import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Schema from "effect/Schema";

import { lastPassDescriptor } from "../release.ts";

export const LastPassProfile = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$(?![\s\S])/),
);

export const LastPassConfig = Schema.Struct({
  account: Schema.String.check(
    Schema.isMaxLength(253),
    Schema.isPattern(/^[^\s\x00-\x1f\x7f@]+@[^\s\x00-\x1f\x7f@]+$(?![\s\S])/),
  ),
  profile: LastPassProfile,
});
export type LastPassConfig = typeof LastPassConfig.Type;

const referencePattern = /^lastpass:\/\/([1-9][0-9]{0,31})\/(password|username|note)$(?![\s\S])/;

export interface LastPassReference {
  readonly id: string;
  readonly field: "password" | "username" | "note";
}

export function parseLastPassReference(reference: string): LastPassReference | undefined {
  const match = referencePattern.exec(reference);
  const id = match?.[1];
  const field = match?.[2];
  return id !== undefined && (field === "password" || field === "username" || field === "note")
    ? { id, field }
    : undefined;
}

export const definition = defineSecretProvider({
  kind: lastPassDescriptor.kind,
  label: lastPassDescriptor.label,
  configSchema: LastPassConfig,
  configFields: lastPassDescriptor.configFields,
  capabilities: lastPassDescriptor.capabilities,
  isReference: (reference) => parseLastPassReference(reference) !== undefined,
  referencePlaceholder: lastPassDescriptor.referencePlaceholder,
  invalidReferenceMessage: lastPassDescriptor.invalidReferenceMessage,
});
