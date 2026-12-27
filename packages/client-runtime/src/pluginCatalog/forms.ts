import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginSettingsInputValue,
  PluginSettingsScalarField,
  PluginSettingsValue,
} from "@t3tools/contracts/pluginCatalog";
import type { PluginSettingsPageFields } from "@t3tools/contracts/pluginScreens";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ExtensionSettingValue, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { type M, msg } from "gt-i18n";

import {
  isBlankSecretDraft,
  type SecretRequestSource,
  type SecretSettingDraft,
  secretSettingDraft,
  secretSettingDraftValue,
} from "../secretRequest.ts";
import { extensionSettingKey, resolvePluginSetting } from "./extensionSettings.ts";

/** One declared option as the host draws it, from a provider's options or a settings page. */
export interface PluginFormField {
  readonly key: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly kind: "boolean" | "number" | "text" | "secret";
  readonly multiline: boolean;
  readonly saved: PluginSettingsValue | undefined;
  /** Takes a secret provider's reference, never the secret itself. */
  readonly referenceOnly: boolean;
  /** Whether saving null changes anything. */
  readonly clearable: boolean;
}

export type PluginFormDraft = Readonly<Record<string, boolean | string | SecretSettingDraft>>;
export type PluginFormValues = Readonly<Record<string, PluginSettingsInputValue>>;

export function providerFormFields(
  fields: ReadonlyArray<PluginSettingsScalarField>,
  values: Readonly<Record<string, PluginSettingsValue>>,
): ReadonlyArray<PluginFormField> {
  return fields.map((field) => {
    const saved = values[field.key];
    return {
      key: field.key,
      label: field.label,
      description: field.description,
      placeholder: "placeholder" in field ? field.placeholder : undefined,
      kind: field.type,
      multiline: field.type === "text" && field.multiline === true,
      saved,
      referenceOnly: false,
      clearable: field.type === "secret" && field.required !== true && isSavedPluginSecret(saved),
    };
  });
}

/** The fields of a settings page that can be set for `projectId`, or for the whole environment. */
export function extensionFormFields(
  page: PluginSettingsPageFields,
  projectId: ProjectId | null,
  saved: Readonly<Record<string, ExtensionSettingValue>>,
): ReadonlyArray<PluginFormField> {
  const scope = projectId === null ? "environment" : "project";
  return page.fields
    .filter((field) => field.scopes.includes(scope))
    .map((field) => {
      const state = resolvePluginSetting(page.id, field, projectId, saved);
      return {
        key: field.id,
        label: field.label,
        kind: field.kind === "secret-reference" ? "secret" : field.kind,
        multiline: false,
        saved: state.value ?? undefined,
        referenceOnly: field.kind === "secret-reference",
        clearable: state.source === scope,
      };
    });
}

export function extensionSettingsPatch(
  pageId: string,
  projectId: ProjectId | null,
  values: PluginFormValues,
): ServerSettingsPatch {
  return {
    extensionSettings: Object.fromEntries(
      Object.entries(values).map(([fieldId, value]) => [
        extensionSettingKey(pageId, fieldId, projectId),
        value,
      ]),
    ),
  };
}

export const isSavedPluginSecret = (value: PluginSettingsValue | undefined): boolean =>
  isSecretReference(value) || (typeof value === "object" && "saved" in value && value.saved);

const savedReference = ({ saved }: PluginFormField): SecretReference | undefined =>
  isSecretReference(saved) ? saved : undefined;

function initialValue(field: PluginFormField) {
  switch (field.kind) {
    case "boolean":
      return field.saved === true;
    case "secret":
      return secretSettingDraft(savedReference(field));
    case "number":
    case "text":
      return typeof field.saved === "string" || typeof field.saved === "number"
        ? String(field.saved)
        : "";
  }
}

export const pluginFormDraft = (fields: ReadonlyArray<PluginFormField>): PluginFormDraft =>
  Object.fromEntries(fields.map((field) => [field.key, initialValue(field)]));

export const draftText = (draft: PluginFormDraft, key: string) => {
  const value = draft[key];
  return typeof value === "string" ? value : "";
};

export const draftSecret = (draft: PluginFormDraft, key: string): SecretSettingDraft => {
  const value = draft[key];
  return typeof value === "object" ? value : { sourceId: null, text: "" };
};

/** What the form changes, and what is wrong with it by field. Unchanged fields are left out. */
export function settlePluginForm(
  fields: ReadonlyArray<PluginFormField>,
  draft: PluginFormDraft,
  sources: (saved: SecretReference | undefined) => ReadonlyArray<SecretRequestSource>,
  resolve: M,
): { readonly values: PluginFormValues; readonly problem: string | undefined } {
  const values: Record<string, PluginSettingsInputValue> = {};
  let problem: string | undefined;
  for (const field of fields) {
    if (field.kind === "boolean") {
      const value = draft[field.key] === true;
      if (value !== (field.saved === true)) values[field.key] = value;
      continue;
    }
    if (field.kind === "secret") {
      const secret = draftSecret(draft, field.key);
      const saved = savedReference(field);
      // The client never has a stored secret, so a blank one means it stays.
      if (isBlankSecretDraft(secret)) continue;
      if (secret.sourceId === saved?.provider && secret.text === saved?.reference) continue;
      const value = secretSettingDraftValue(secret, sources(saved));
      if (value === undefined || (field.referenceOnly && typeof value === "string"))
        problem ??= resolve(msg("Enter a valid secret reference."));
      else values[field.key] = value;
      continue;
    }
    const text = draftText(draft, field.key);
    if (text === initialValue(field)) continue;
    if (text.trim() === "") values[field.key] = null;
    else if (field.kind === "text") values[field.key] = text;
    else if (Number.isFinite(Number(text))) values[field.key] = Number(text);
    else problem ??= resolve(msg`Enter a number for ${{ setting: field.label }}.`);
  }
  return { values, problem };
}

/** The notes under a form: what its fields say about themselves, then what the form adds. */
export const pluginFormNotes = (
  fields: ReadonlyArray<PluginFormField>,
  note: string | undefined,
): string | undefined => {
  const notes = fields.flatMap(({ label, description }) =>
    description ? [fields.length > 1 ? `${label}: ${description}` : description] : [],
  );
  return [...notes, ...(note ? [note] : [])].join("\n\n") || undefined;
};
