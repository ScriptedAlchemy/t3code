import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderDescriptor } from "@t3tools/contracts/secretProvider";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { SecretProviderConfig } from "@t3tools/contracts/settings";
import { secretProviderText } from "@t3tools/client-runtime/secret-request";
import * as Result from "effect/Result";
import { useRef, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  draftFromSecretProvider,
  secretProviderFromDraft,
  type SecretProviderDraft,
  type SecretProviderDraftIssues,
} from "./SecretProviderDialog.logic";

/** Mounted per open, so each open starts from a fresh draft. */
export function SecretProviderDialog({
  onClose,
  environmentId,
  environmentLabel,
  existingIds,
  existing,
  catalog,
}: {
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly existingIds: ReadonlySet<string>;
  readonly existing?: { readonly id: SecretProviderId; readonly config: SecretProviderConfig };
  readonly catalog: ReadonlyArray<SecretProviderDescriptor>;
}) {
  const messages = useMessages();
  const gt = useGT();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [draft, setDraft] = useState<SecretProviderDraft>(
    existing
      ? draftFromSecretProvider(
          existing.config,
          catalog.find((entry) => entry.kind === existing.config.kind),
        )
      : { name: "", kind: catalog.find((entry) => entry.available)?.kind ?? "", fields: {} },
  );
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const inFlight = useRef(false);
  const descriptor = catalog.find((entry) => entry.kind === draft.kind);
  const result = secretProviderFromDraft(
    draft,
    existingIds,
    existing ? { mode: "edit", id: existing.id, kind: existing.config.kind } : { mode: "add" },
    catalog,
    messages,
  );
  const issues: SecretProviderDraftIssues = Result.isFailure(result)
    ? result.failure
    : { fields: {} };
  const nameError = submitted ? issues.name : undefined;
  const update = (patch: Partial<SecretProviderDraft>) => {
    setSaveFailed(false);
    setDraft({ ...draft, ...patch });
  };
  const save = () => {
    setSubmitted(true);
    if (Result.isFailure(result) || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setSaveFailed(false);
    updateSettings(
      { secretProviders: { [result.success.id]: result.success.config } },
      {
        onSaved: () => {
          inFlight.current = false;
          setSaving(false);
          onClose();
        },
        onFailed: () => {
          inFlight.current = false;
          setSaving(false);
          setSaveFailed(true);
        },
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {existing ? gt`Edit ${{ label: existing.config.label }}` : gt`Add a secret provider`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Secrets are read by the selected provider on <Var>{environmentLabel}</Var>. Saved
              settings keep a reference to the value.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="secret-provider-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="secret-provider-kind">
                <T>Provider</T>
              </Label>
              <Select
                value={draft.kind || null}
                disabled={saving || existing !== undefined}
                onValueChange={(kind) => {
                  if (kind !== null) update({ kind, fields: {} });
                }}
              >
                <SelectTrigger id="secret-provider-kind" aria-label={gt`Secret provider type`}>
                  <SelectValue>{descriptor?.label ?? draft.kind}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {catalog.map((entry) => (
                    <SelectItem key={entry.kind} value={entry.kind} disabled={!entry.available}>
                      {entry.available ? entry.label : gt`${{ label: entry.label }} (unavailable)`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {issues.kind !== undefined ? (
                <p role="alert" className="text-xs text-destructive">
                  {issues.kind}
                </p>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="secret-provider-name">
                <T>Name</T>
              </Label>
              <Input
                id="secret-provider-name"
                placeholder={gt`Personal`}
                value={draft.name}
                onChange={(event) => update({ name: event.target.value })}
                maxLength={64}
                disabled={saving}
                aria-invalid={nameError !== undefined}
                aria-describedby={
                  nameError !== undefined ? "secret-provider-name-error" : undefined
                }
                autoFocus
              />
              {nameError !== undefined ? (
                <p
                  id="secret-provider-name-error"
                  role="alert"
                  className="text-xs text-destructive"
                >
                  {nameError}
                </p>
              ) : null}
            </div>
            {descriptor?.configFields.map((field) => {
              const fieldId = "secret-provider-field-" + field.key;
              const error =
                submitted && Object.hasOwn(issues.fields, field.key)
                  ? issues.fields[field.key]
                  : undefined;
              return (
                <div key={field.key} className="grid gap-1.5">
                  <Label htmlFor={fieldId}>{secretProviderText(field.label, messages)}</Label>
                  <Input
                    id={fieldId}
                    placeholder={field.placeholder}
                    value={
                      Object.hasOwn(draft.fields, field.key) ? (draft.fields[field.key] ?? "") : ""
                    }
                    onChange={(event) =>
                      update({
                        fields: { ...draft.fields, [field.key]: event.target.value },
                      })
                    }
                    maxLength={field.maxLength}
                    disabled={saving || !descriptor.available}
                    spellCheck={false}
                    autoComplete="off"
                    aria-invalid={error !== undefined}
                    aria-describedby={error !== undefined ? fieldId + "-error" : undefined}
                  />
                  {error !== undefined ? (
                    <p id={fieldId + "-error"} role="alert" className="text-xs text-destructive">
                      {error}
                    </p>
                  ) : null}
                  {field.description !== undefined ? (
                    <p className="text-xs text-muted-foreground">
                      {secretProviderText(field.description, messages)}
                    </p>
                  ) : null}
                </div>
              );
            })}
            {saveFailed ? (
              <p role="alert" className="text-xs text-destructive">
                <T>The provider was not saved. Check the settings and try again.</T>
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="secret-provider-form"
            disabled={
              saving || descriptor?.available !== true || (submitted && Result.isFailure(result))
            }
          >
            {saving ? gt`Saving…` : existing ? gt`Save changes` : gt`Add provider`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
