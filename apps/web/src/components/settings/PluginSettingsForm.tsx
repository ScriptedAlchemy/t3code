import { useAtomValue } from "@effect/atom-react";
import {
  isSecretReference,
  MAX_PLUGIN_SETTINGS_TEXT_LENGTH,
  type EnvironmentId,
  type PluginSettings,
  type PluginSettingsChangeResult,
  type PluginSettingsField,
  type PluginSettingsInputValue,
  type PluginSettingsScalarField,
  type PluginSettingsValue,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useId, useState } from "react";

import { serverEnvironment } from "../../state/server";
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
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import type { PluginSettingsEdit, usePluginSettings } from "./pluginCatalog";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { waitWhile, type PluginActions } from "./usePluginActions";

type SettingsApi = ReturnType<typeof usePluginSettings>;
type ListField = Extract<PluginSettingsField, { readonly type: "list" }>;
type ListRowValue = PluginSettings["lists"][string][number];
type TestResult = NonNullable<PluginSettingsChangeResult["test"]>;
/** One run of the connection test, for the values the row had when it started. */
interface RowTest {
  readonly row: ListRowValue;
  readonly result: TestResult | null;
}

/** Outside the components, because React Compiler can't compile a computed key in a pattern. */
const omitKey = <Value,>(record: Readonly<Record<string, Value>>, key: string) => {
  const { [key]: _omitted, ...rest } = record;
  return rest;
};

/**
 * What a connection that can't manage providers sees instead of the options: the names that every
 * account's connection picker already lists. Being listed doesn't mean the server answers.
 */
export function PluginOptionNames({
  environmentId,
  pluginId,
  active,
}: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
  readonly active: boolean;
}) {
  const gt = useGT();
  const plugin = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    config?.providerPlugins?.find((entry) => entry.pluginId === pluginId),
  );
  // Presets repeat for each group of providers that can use them.
  const names = new Map(
    plugin?.preparationPresets?.flatMap(({ choices }) =>
      choices.map(({ id, label }) => [id, label] as const),
    ),
  );
  return (
    <SettingsSection
      id="plugin-options"
      title={gt`Options`}
      description={
        names.size > 0
          ? gt`This connection can't manage providers, so it sees names only. T3 Code hasn't checked whether they respond.`
          : undefined
      }
    >
      {names.size === 0 ? (
        <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
          {plugin?.available ? (
            <T>
              There are no names to show. This connection can't manage providers, so it can't see
              this plugin's other options.
            </T>
          ) : (
            <T>
              This plugin isn't running, so there are no names to show. This connection can't manage
              providers, so it can't see this plugin's other options.
            </T>
          )}
        </p>
      ) : (
        [...names].map(([id, name]) => (
          <SettingsRow
            key={id}
            title={name}
            control={
              <span className="text-xs text-muted-foreground">
                {active ? gt`Available to accounts` : gt`Disabled`}
              </span>
            }
          />
        ))
      )}
    </SettingsSection>
  );
}

/** The options a provider plugin declares. The host draws, saves and tests them. */
export function PluginSettingsForm({
  environmentId,
  api,
  active,
  restartRequired,
  actions,
  accountsUsing,
}: {
  readonly environmentId: EnvironmentId;
  readonly api: SettingsApi;
  /** A disabled plugin keeps its options, shown but not editable. */
  readonly active: boolean;
  /** A plugin the server has not loaded yet has no options to read. */
  readonly restartRequired: boolean;
  readonly actions: PluginActions;
  readonly accountsUsing: (rowId: string) => ReadonlyArray<string>;
}) {
  const gt = useGT();
  const { settings } = api;
  const [tests, setTests] = useState<Readonly<Record<string, RowTest>>>({});
  if (!settings) {
    return (
      <SettingsSection id="plugin-options" title={gt`Options`}>
        <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
          {!api.error ? (
            <T>Loading options…</T>
          ) : restartRequired ? (
            <T>You can set these options after the restart.</T>
          ) : (
            <span role="alert">{api.error}</span>
          )}
        </p>
      </SettingsSection>
    );
  }
  // A replaced key looks the same as the old one here, so every save ends what was tested before.
  const change: SettingsApi["change"] = async (edit) => {
    const values =
      edit.action === "set" ? [edit.value] : "values" in edit ? Object.values(edit.values) : [];
    if (
      values.some(
        (value) => typeof value === "string" && value.length > MAX_PLUGIN_SETTINGS_TEXT_LENGTH,
      )
    )
      return {
        ok: false,
        message: gt`Use at most ${{ count: MAX_PLUGIN_SETTINGS_TEXT_LENGTH }} characters.`,
      };
    setTests({});
    const result = await api.change(edit);
    setTests({});
    return result;
  };
  const test = async (row: ListRowValue) => {
    const started: RowTest = { row, result: null };
    setTests((current) => ({ ...current, [row.rowId]: started }));
    const response = await api.change({ action: "test", rowId: row.rowId });
    const result = response.ok
      ? (response.value.test ?? null)
      : { ok: false, message: response.message };
    setTests((current) => {
      if (current[row.rowId] !== started) return current;
      return result ? { ...current, [row.rowId]: { row, result } } : omitKey(current, row.rowId);
    });
  };
  const save = async (edit: PluginSettingsEdit) => {
    const result = await change(edit);
    if (!result.ok) actions.reportError(gt`Could not save this option`, result.message);
    return result.ok;
  };
  const canEdit = active;
  const scalars = settings.fields.flatMap((field) => (field.type === "list" ? [] : [field]));
  const lists = settings.fields.flatMap((field) => (field.type === "list" ? [field] : []));
  return (
    <>
      {scalars.length > 0 ? (
        <SettingsSection id="plugin-options" title={gt`Options`}>
          {scalars.map((field) => (
            <SettingsRow
              key={field.key}
              id={`plugin-option-${field.key}`}
              title={field.label}
              description={
                field.description ? (
                  <span id={`plugin-option-${field.key}-description`}>{field.description}</span>
                ) : undefined
              }
              control={
                <ScalarControl
                  environmentId={environmentId}
                  field={field}
                  value={settings.values[field.key]}
                  disabled={!canEdit}
                  onSave={(value) => void save({ action: "set", key: field.key, value })}
                />
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      {lists.map((field) => (
        <ListSection
          key={field.key}
          environmentId={environmentId}
          field={field}
          rows={settings.lists[field.key] ?? []}
          change={change}
          tests={tests}
          onTest={(row) => void test(row)}
          canEdit={canEdit}
          actions={actions}
          accountsUsing={accountsUsing}
          onRemove={(rowId) => save({ action: "removeRow", list: field.key, rowId })}
        />
      ))}
    </>
  );
}

function ScalarControl({
  environmentId,
  field,
  value,
  disabled,
  onSave,
}: {
  readonly environmentId: EnvironmentId;
  readonly field: PluginSettingsScalarField;
  readonly value: PluginSettingsValue | undefined;
  readonly disabled: boolean;
  readonly onSave: (value: PluginSettingsInputValue) => void;
}) {
  const sources = useSecretSources(environmentId);
  const descriptionId = field.description ? `plugin-option-${field.key}-description` : undefined;
  switch (field.type) {
    case "boolean":
      return (
        <Switch
          checked={value === true}
          disabled={disabled}
          aria-label={field.label}
          aria-describedby={descriptionId}
          onCheckedChange={onSave}
        />
      );
    case "secret":
      return (
        <>
          <SecretSourceInput
            size="sm"
            environmentId={environmentId}
            sources={sources}
            value={isSecretReference(value) ? value : ""}
            configured={isSavedSecret(value)}
            disabled={disabled}
            aria-label={field.label}
            aria-describedby={descriptionId}
            onCommit={(next) => onSave(next === "" ? null : next)}
            onSecretChange={(secret) => onSave(secret ?? null)}
          />
          {!field.required && isSavedSecret(value) && !disabled ? (
            <Button size="xs" variant="ghost-muted" onClick={() => onSave(null)}>
              <T>Remove the saved value</T>
            </Button>
          ) : null}
        </>
      );
    case "number":
    case "text":
      if (field.type === "text" && field.multiline) {
        return (
          <DraftTextarea
            key={String(value ?? "")}
            value={typeof value === "string" ? value : ""}
            placeholder={field.placeholder}
            disabled={disabled}
            label={field.label}
            aria-describedby={descriptionId}
            onCommit={(next) => onSave(next.trim() === "" ? null : next)}
          />
        );
      }
      return (
        <DraftInput
          size="sm"
          type={field.type === "number" ? "number" : "text"}
          min={field.type === "number" ? field.minimum : undefined}
          max={field.type === "number" ? field.maximum : undefined}
          step={field.type === "number" ? "any" : undefined}
          value={typeof value === "string" || typeof value === "number" ? String(value) : ""}
          placeholder={field.type === "text" ? field.placeholder : undefined}
          disabled={disabled}
          aria-label={field.label}
          aria-describedby={descriptionId}
          onCommit={(next) => {
            if (next.trim() === "") onSave(null);
            else if (field.type === "text") onSave(next);
            else if (Number.isFinite(Number(next))) onSave(Number(next));
          }}
        />
      );
  }
}

function DraftTextarea({
  value,
  label,
  onCommit,
  ...props
}: {
  readonly value: string;
  readonly label: string;
  readonly placeholder: string | undefined;
  readonly disabled: boolean;
  readonly "aria-describedby": string | undefined;
  readonly onCommit: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  return (
    <Textarea
      {...props}
      aria-label={label}
      spellCheck={false}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== value) onCommit(draft);
      }}
    />
  );
}

const hasSavedSecret = (value: PluginSettingsValue | undefined) =>
  isSavedSecret(value) || isSecretReference(value);

const isSavedSecret = (value: PluginSettingsValue | undefined) =>
  typeof value === "object" && "saved" in value && value.saved;

function ListSection({
  environmentId,
  field,
  rows,
  change,
  tests,
  onTest,
  canEdit,
  actions,
  accountsUsing,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly field: ListField;
  readonly rows: ReadonlyArray<ListRowValue>;
  readonly change: SettingsApi["change"];
  readonly tests: Readonly<Record<string, RowTest>>;
  readonly onTest: (row: ListRowValue) => void;
  readonly canEdit: boolean;
  readonly actions: PluginActions;
  readonly accountsUsing: (rowId: string) => ReadonlyArray<string>;
  readonly onRemove: (rowId: string) => Promise<unknown>;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState<{ readonly row: ListRowValue | null } | null>(null);
  const [open, setOpen] = useState(false);
  const [addedFirst, setAddedFirst] = useState(false);
  const sectionId = `plugin-option-${field.key}`;
  const edit = (row: ListRowValue | null) => {
    setEditing({ row });
    setAddedFirst(false);
    setOpen(true);
  };
  return (
    <SettingsSection
      id={sectionId}
      title={field.label}
      description={
        field.description ??
        gt`Changes apply without a restart. Running sessions keep the settings they started with.`
      }
      headerAction={
        canEdit && rows.length > 0 ? (
          <Button size="xs" variant="ghost-muted" onClick={() => edit(null)}>
            <PlusIcon />
            <T context="verb, adds a row to the list">Add</T>
          </Button>
        ) : null
      }
    >
      {rows.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-3 sm:px-4">
          <p className="text-sm text-muted-foreground">
            <T>Nothing here yet. Add one to start using this plugin.</T>
          </p>
          {canEdit ? (
            <Button size="xs" onClick={() => edit(null)}>
              <T context="verb, adds a row to the list">Add</T>
            </Button>
          ) : null}
        </div>
      ) : (
        rows.map((row) => (
          <ListRow
            key={row.rowId}
            field={field}
            row={row}
            test={tests[row.rowId]}
            onTest={() => onTest(row)}
            canEdit={canEdit}
            accounts={accountsUsing(row.rowId)}
            onEdit={() => edit(row)}
            onRemove={() => {
              const accounts = accountsUsing(row.rowId);
              actions.ask({
                title: gt`Remove ${{ name: rowName(field, row) }}?`,
                description:
                  accounts.length > 0 ? (
                    <T>
                      These accounts will stop working: <Var>{accounts.join(", ")}</Var>.
                    </T>
                  ) : (
                    <T>No accounts use it.</T>
                  ),
                confirm: gt`Remove`,
                destructive: true,
                providerSetting: true,
                focusAfter: sectionId,
                run: () => onRemove(row.rowId),
              });
            }}
          />
        ))
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup
          className="max-w-lg"
          // The first row replaces the empty state, and the button that opened this with it.
          {...(addedFirst ? { finalFocus: () => document.getElementById(sectionId) } : {})}
        >
          {editing ? (
            <RowForm
              key={editing.row?.rowId ?? "new"}
              environmentId={environmentId}
              field={field}
              row={editing.row}
              change={change}
              onSaved={() => setAddedFirst(rows.length === 0)}
              onClose={() => setOpen(false)}
            />
          ) : null}
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}

const rowName = (field: ListField, row: ListRowValue) => {
  const name = row.values[field.displayNameField];
  return typeof name === "string" && name ? name : field.label;
};

function ListRow({
  field,
  row,
  test,
  onTest,
  canEdit,
  accounts,
  onEdit,
  onRemove,
}: {
  readonly field: ListField;
  readonly row: ListRowValue;
  readonly test: RowTest | undefined;
  readonly onTest: () => void;
  readonly canEdit: boolean;
  readonly accounts: ReadonlyArray<string>;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const name = rowName(field, row);
  // Another client can also change the row.
  const current = test?.row === row ? test : undefined;
  const summary = field.fields.find(
    (entry) => entry.type === "text" && entry.key !== field.displayNameField,
  );
  const detail = canEdit && summary ? row.values[summary.key] : undefined;
  return (
    <SettingsRow
      className="wrap-anywhere"
      title={name}
      description={
        typeof detail === "string" ? (
          <span className="break-all whitespace-pre-line">{detail}</span>
        ) : undefined
      }
      status={
        <>
          {accounts.length > 0 ? (
            <p>
              <T>
                Used by <Var>{accounts.join(", ")}</Var>
              </T>
            </p>
          ) : null}
          {current ? (
            <p
              role="status"
              className={
                current.result === null
                  ? undefined
                  : current.result.ok
                    ? "text-success-foreground"
                    : "text-destructive"
              }
            >
              {current.result === null ? gt`Testing…` : current.result.message}
              {current.result?.details ? ` ${current.result.details}` : null}
            </p>
          ) : null}
        </>
      }
      control={
        canEdit ? (
          <>
            {field.testable ? (
              <Button
                size="xs"
                variant="outline"
                aria-label={gt`Test ${{ name }}`}
                {...waitWhile(current?.result === null, onTest)}
              >
                {current?.result === null ? <Spinner /> : null}
                <T context="verb, checks a connection">Test</T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost-muted"
              aria-label={gt`Edit ${{ name }}`}
              onClick={onEdit}
            >
              <T>Edit</T>
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              aria-label={gt`Remove ${{ name }}`}
              onClick={onRemove}
            >
              <T>Remove</T>
            </Button>
          </>
        ) : null
      }
    />
  );
}

function RowForm({
  environmentId,
  field,
  row,
  change,
  onSaved,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly field: ListField;
  readonly row: ListRowValue | null;
  readonly change: SettingsApi["change"];
  readonly onSaved: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const sources = useSecretSources(environmentId);
  // Only what the user changed, so an untouched secret is not sent back.
  const [draft, setDraft] = useState<Readonly<Record<string, PluginSettingsInputValue>>>({});
  const [secretValidity, setSecretValidity] = useState<Readonly<Record<string, boolean>>>({});
  const secretsReady = Object.values(secretValidity).every(Boolean);
  const validateSecret = (key: string, valid: boolean) =>
    setSecretValidity((current) => ({ ...current, [key]: valid }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const values = { ...row?.values, ...draft };
  const set = (id: string, value: PluginSettingsInputValue) => setDraft({ ...draft, [id]: value });
  const reset = (id: string) => setDraft(omitKey(draft, id));
  const missing = field.fields.some((entry) => {
    const value = values[entry.key];
    if (entry.type === "boolean" || !entry.required) return false;
    if (entry.type === "secret") return !value && !hasSavedSecret(row?.values[entry.key]);
    return value === undefined || String(value).trim() === "";
  });
  const submit = async (form: HTMLFormElement) => {
    setSaving(true);
    setError(null);
    // An emptied secret field keeps what is saved. Only its Remove button sends a removal.
    const blank = new Set(
      field.fields.flatMap(({ type, key }) =>
        type === "secret" && draft[key] === "" ? [key] : [],
      ),
    );
    const updates = Object.fromEntries(Object.entries(draft).filter(([key]) => !blank.has(key)));
    const result = await change(
      row
        ? { action: "updateRow", list: field.key, rowId: row.rowId, values: updates }
        : { action: "addRow", list: field.key, values: updates },
    );
    // A disconnect unmounts Settings before the save can report its failure.
    if (!form.isConnected) {
      if (!result.ok)
        toastManager.add({
          type: "error",
          title: gt`Could not save this option`,
          description: result.message,
        });
      return;
    }
    setSaving(false);
    if (result.ok) {
      onSaved();
      onClose();
    } else setError(result.message);
  };
  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault();
        if (!saving && !missing && secretsReady) void submit(event.currentTarget);
      }}
    >
      <DialogHeader>
        <DialogTitle>{row ? gt`Edit ${{ name: rowName(field, row) }}` : gt`New entry`}</DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4 wrap-anywhere">
          {/* Scrolls with the fields: beside an on-screen keyboard there is no room to pin it. */}
          {field.description ? <DialogDescription>{field.description}</DialogDescription> : null}
          {field.fields.map((entry, index) => {
            const id = `${formId}-${entry.key}`;
            const descriptionId = entry.description ? `${id}-description` : undefined;
            const value = values[entry.key];
            return (
              <div key={entry.key} className="grid gap-1.5">
                <Label htmlFor={id}>{entry.label}</Label>
                {entry.type === "boolean" ? (
                  <Switch
                    id={id}
                    checked={value === true}
                    aria-describedby={descriptionId}
                    onCheckedChange={(next) => set(entry.key, next)}
                  />
                ) : entry.type === "secret" ? (
                  <>
                    <SecretSourceInput
                      key={value === null ? "removed" : "active"}
                      id={id}
                      disabled={value === null}
                      environmentId={environmentId}
                      sources={sources}
                      aria-label={entry.label}
                      aria-required={entry.required}
                      aria-describedby={descriptionId}
                      placeholder={entry.placeholder}
                      configured={value !== null && hasSavedSecret(row?.values[entry.key])}
                      value={
                        isSecretReference(value) ? value : typeof value === "string" ? value : ""
                      }
                      onChange={(event) => set(entry.key, event.currentTarget.value)}
                      onValidityChange={(valid) => validateSecret(entry.key, valid)}
                      onSecretChange={(secret) => set(entry.key, secret ?? "")}
                    />
                    {!entry.required && hasSavedSecret(row?.values[entry.key]) ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-muted"
                        className="w-fit"
                        onClick={() => {
                          validateSecret(entry.key, true);
                          if (value === null) reset(entry.key);
                          else set(entry.key, null);
                        }}
                      >
                        {value === null ? gt`Keep the saved value` : gt`Remove the saved value`}
                      </Button>
                    ) : null}
                  </>
                ) : entry.type === "text" && entry.multiline ? (
                  <Textarea
                    id={id}
                    autoFocus={index === 0}
                    aria-required={entry.required}
                    aria-describedby={descriptionId}
                    spellCheck={false}
                    placeholder={entry.placeholder}
                    value={typeof value === "string" ? value : ""}
                    onChange={(event) => set(entry.key, event.target.value)}
                  />
                ) : (
                  <Input
                    id={id}
                    type={entry.type === "number" ? "number" : "text"}
                    autoFocus={index === 0}
                    autoComplete="off"
                    aria-required={entry.required}
                    aria-describedby={descriptionId}
                    spellCheck={false}
                    placeholder={entry.type === "text" ? entry.placeholder : undefined}
                    min={entry.type === "number" ? entry.minimum : undefined}
                    max={entry.type === "number" ? entry.maximum : undefined}
                    step={entry.type === "number" ? "any" : undefined}
                    value={typeof value === "string" || typeof value === "number" ? value : ""}
                    onChange={(event) =>
                      set(
                        entry.key,
                        entry.type === "number" && event.target.value !== ""
                          ? Number(event.target.value)
                          : event.target.value,
                      )
                    }
                  />
                )}
                {entry.description ? (
                  <p id={descriptionId} className="text-xs text-muted-foreground">
                    {entry.description}
                  </p>
                ) : null}
              </div>
            );
          })}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button type="button" variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="submit"
          disabled={missing || !secretsReady}
          aria-disabled={saving || undefined}
        >
          {saving ? gt`Saving…` : gt`Save`}
        </Button>
      </DialogFooter>
    </form>
  );
}
