import { secretProviderText } from "@t3tools/client-runtime/secret-request";
import type { SecretProviderDescriptor } from "@t3tools/contracts/secretProvider";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretProviderLabel, type SecretProviderConfig } from "@t3tools/contracts/settings";
import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const decodeSecretProviderId = Schema.decodeOption(SecretProviderId);
const decodeSecretProviderLabel = Schema.decodeResult(SecretProviderLabel);
const builtinConfigDecoders = new Map(
  builtInSecretProviderDefinitions.definitions.map((definition) => [
    definition.kind,
    Schema.decodeUnknownOption(definition.configSchema),
  ]),
);

/** Stable across renames so existing secret references keep their configured owner. */
function secretProviderIdFromName(name: string): SecretProviderId | null {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  return Option.getOrNull(decodeSecretProviderId(slug));
}

/** Names with no Latin letter or digit (Cyrillic, CJK) have no slug, so they take the first free generic id. */
function fallbackSecretProviderId(existingIds: ReadonlySet<string>): SecretProviderId {
  for (let n = 1; ; n += 1) {
    const id = SecretProviderId.make(n === 1 ? "one-password" : `one-password-${n}`);
    if (!existingIds.has(id)) return id;
  }
}

export interface SecretProviderDraft {
  readonly name: string;
  readonly kind: string;
  readonly fields: Readonly<Record<string, string>>;
}

export function draftFromSecretProvider(
  provider: SecretProviderConfig,
  descriptor: SecretProviderDescriptor | undefined,
): SecretProviderDraft {
  const config = provider.config;
  return {
    name: provider.label,
    kind: provider.kind,
    fields: Object.fromEntries(
      (descriptor?.configFields ?? []).map(({ key }) => [
        key,
        typeof config === "object" &&
        config !== null &&
        Object.hasOwn(config, key) &&
        typeof (config as Record<string, unknown>)[key] === "string"
          ? (config as Record<string, string>)[key]!
          : "",
      ]),
    ),
  };
}

export type SecretProviderTarget =
  | { readonly mode: "add" }
  | { readonly mode: "edit"; readonly id: SecretProviderId; readonly kind: string };

export interface SecretProviderDraftIssues {
  readonly name?: string;
  readonly kind?: string;
  readonly fields: Readonly<Record<string, string>>;
}

/** Sends only declared public fields; the server preserves the private configuration. */
export function secretProviderFromDraft(
  draft: SecretProviderDraft,
  existingIds: ReadonlySet<string>,
  target: SecretProviderTarget,
  catalog: ReadonlyArray<SecretProviderDescriptor>,
  resolve: MessageResolver = mSource,
): Result.Result<
  { readonly id: SecretProviderId; readonly config: SecretProviderConfig },
  SecretProviderDraftIssues
> {
  const label = decodeSecretProviderLabel(draft.name.trim());
  const definition = catalog.find((candidate) => candidate.kind === draft.kind);
  const kindIssue =
    !definition?.available || (target.mode === "edit" && target.kind !== draft.kind)
      ? resolve(msg("This secret provider is unavailable."))
      : undefined;
  let id: SecretProviderId | null = null;
  let nameIssue: string | undefined;
  if (Result.isFailure(label)) {
    nameIssue = resolve(msg("Enter a name of up to 64 characters."));
  } else if (target.mode === "edit") {
    id = target.id;
  } else {
    id = secretProviderIdFromName(label.success) ?? fallbackSecretProviderId(existingIds);
    if (existingIds.has(id)) nameIssue = resolve(msg("A secret provider with this name exists."));
  }

  const fields: Record<string, string> = {};
  const configEntries: Array<readonly [string, string]> = [];
  for (const field of definition?.configFields ?? []) {
    const value = (
      Object.hasOwn(draft.fields, field.key) ? (draft.fields[field.key] ?? "") : ""
    ).trim();
    if (value.length === 0) {
      if (field.required)
        fields[field.key] = resolve(
          msg`Enter ${{ field: secretProviderText(field.label, resolve) }}.`,
        );
      continue;
    }
    if (value.length > field.maxLength) {
      fields[field.key] = resolve(msg`Use at most ${{ count: field.maxLength }} characters.`);
      continue;
    }
    configEntries.push([field.key, value]);
  }
  const config = Object.fromEntries(configEntries);
  const decodeBuiltinConfig = definition && builtinConfigDecoders.get(definition.kind);
  if (definition && decodeBuiltinConfig && Object.keys(fields).length === 0) {
    const decoded = decodeBuiltinConfig(config);
    if (Option.isNone(decoded)) {
      for (const field of definition.configFields)
        fields[field.key] = resolve(msg("Check this value."));
    }
  }
  if (
    id === null ||
    nameIssue !== undefined ||
    kindIssue !== undefined ||
    Result.isFailure(label) ||
    Object.keys(fields).length > 0 ||
    definition === undefined
  ) {
    return Result.fail({
      ...(nameIssue === undefined ? {} : { name: nameIssue }),
      ...(kindIssue === undefined ? {} : { kind: kindIssue }),
      fields,
    });
  }
  return Result.succeed({ id, config: { kind: definition.kind, label: label.success, config } });
}
