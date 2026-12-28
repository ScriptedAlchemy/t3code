import { useNavigation } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { externalHistoryUpdateNotice } from "@t3tools/client-runtime/externalHistory";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import {
  draftSecret,
  draftText,
  extensionFormFields,
  extensionSettingsPatch,
  isSavedPluginSecret,
  type PluginFormDraft,
  pluginFormDraft,
  type PluginFormField,
  pluginFormNotes,
  type PluginFormValues,
  providerFormFields,
  settlePluginForm,
} from "@t3tools/client-runtime/pluginCatalog/forms";
import {
  externalHistoryNeedsUpdate,
  pluginHostSurface,
  pluginSurfaceUsesProjects,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import { settingSecretSources } from "@t3tools/client-runtime/secret-request";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginCatalogEntry,
  PluginSettings,
  PluginSettingsChangeInput,
  PluginSettingsField,
} from "@t3tools/contracts/pluginCatalog";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { useGT, useMessages } from "gt-react-native";
import { Fragment, useState, type ReactNode } from "react";
import { Keyboard } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { Notice } from "../../components/ui/Notice";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { pushSettingsPage } from "./settings-navigation";

type ListField = Extract<PluginSettingsField, { readonly type: "list" }>;

/** Saves what changed and returns what went wrong, for the user, or null. */
type SaveForm = (values: PluginFormValues) => Promise<string | null>;

const NO_PROJECT = "environment";

/** What an installed plugin lets the user open and set, drawn from what it declares. */
export function PluginOptions(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginCatalogEntry;
}) {
  const { environmentId, plugin } = props;
  const gt = useGT();
  const navigation = useNavigation();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId && !project.isScratch && project.archivedAt == null,
  );
  const [picked, setPicked] = useState<ProjectId | null>(null);
  const project = projects.find(({ id }) => id === picked);
  const projectId = project?.id ?? null;
  const surface = pluginHostSurface(config, plugin.pluginId);
  const { settingsPages, screens } = surface;
  const byProject = pluginSurfaceUsesProjects(surface);
  const shown = screens.filter(
    ({ scope, linkOnly }) => !linkOnly && (scope === "environment" || projectId !== null),
  );
  return (
    <>
      {byProject && projects.length > 0 ? (
        <SettingsSection footer={gt`Choose a project to see what this plugin keeps for it.`}>
          <SettingsSelectRow
            label={gt`Applies to`}
            value={project?.title ?? gt`All projects`}
            actions={[
              { id: NO_PROJECT, title: gt`All projects` },
              ...projects.map(({ id, title }) => ({ id, title })),
            ]}
            onSelect={(id) => setPicked(projects.find((entry) => entry.id === id)?.id ?? null)}
          />
        </SettingsSection>
      ) : null}
      {shown.length > 0 ? (
        <SettingsSection separated>
          {shown.map((screen) => (
            <SettingsRow
              key={screen.localId}
              icon="square.grid.2x2"
              label={screen.title}
              value={screen.description}
              valuePosition="below"
              onPress={() =>
                pushSettingsPage(navigation, "SettingsPluginScreen", {
                  environmentId,
                  pluginId: plugin.pluginId,
                  screenId: screen.localId,
                  ...(screen.scope === "project" && projectId ? { projectId } : {}),
                })
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      {settingsPages.map((page) => (
        <ExtensionPage
          key={`${page.id}:${projectId ?? ""}`}
          environmentId={environmentId}
          page={page}
          projectId={projectId}
        />
      ))}
      {plugin.hasSettings && !plugin.accountRequest && !plugin.startsAfterRestart ? (
        <ProviderOptions
          environmentId={environmentId}
          pluginId={plugin.pluginId}
          disabled={plugin.installed?.enabled !== true}
        />
      ) : null}
    </>
  );
}

/** The host's own permission: the server refuses every search and read while it is off. */
export function ExternalHistoryPermission(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  if (config?.environment.capabilities.externalHistory !== 1) return null;
  const policy = config.managedPolicy;
  const managed = isManagedSettingPath(policy, "externalHistory.enabled");
  const save = async (enabled: boolean) => {
    setPending(true);
    setProblem(undefined);
    const result = await update({
      environmentId,
      input: { patch: { externalHistory: { enabled } } },
    });
    setPending(false);
    setProblem(pluginCommandProblem(result, m) ?? undefined);
  };
  return (
    <>
      {externalHistoryNeedsUpdate(config) ? (
        <Notice
          tone="warning"
          icon="exclamationmark.triangle"
          message={m(externalHistoryUpdateNotice)}
        />
      ) : null}
      <SettingsSection
        problem={problem}
        footer={
          managed
            ? gt`Managed by ${{ organization: policy?.organization }}.`
            : canWrite
              ? gt`Makes these sources available to this environment's connected clients and agents with thread access. Source files stay in their existing locations.`
              : gt`This connection cannot change environment settings.`
        }
      >
        <SettingsSwitchRow
          label={gt`Allow external history search`}
          value={config.settings.externalHistory.enabled}
          disabled={managed || !canWrite || pending}
          onValueChange={(enabled) => void save(enabled)}
        />
      </SettingsSection>
    </>
  );
}

function ExtensionPage(props: {
  readonly environmentId: EnvironmentId;
  readonly page: ReturnType<typeof pluginHostSurface>["settingsPages"][number];
  readonly projectId: ProjectId | null;
}) {
  const { environmentId, page, projectId } = props;
  const gt = useGT();
  const m = useMessages();
  const saved = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  if (!saved) return null;
  const fields = extensionFormFields(page, projectId, saved.extensionSettings);
  if (fields.length === 0) return null;
  const save: SaveForm = async (values) =>
    pluginCommandProblem(
      await update({
        environmentId,
        input: { patch: extensionSettingsPatch(page.id, projectId, values) },
      }),
      m,
    );
  return (
    <PluginForm
      environmentId={environmentId}
      title={page.title}
      footer={canWrite ? undefined : gt`This connection cannot change environment settings.`}
      fields={fields}
      disabled={!canWrite}
      onSave={save}
      clearLabel={(label) => gt`Reset ${{ setting: label }}`}
    />
  );
}

function ProviderOptions(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
  readonly disabled: boolean;
}) {
  const { environmentId, pluginId, disabled } = props;
  const gt = useGT();
  const m = useMessages();
  // Reading needs the same grant as changing, so a connection without it asks for nothing.
  const allowed = useAtomValue(
    serverEnvironment.changePluginSettings.permissionAtom(environmentId),
  );
  const query = useEnvironmentQuery(
    allowed ? serverEnvironment.pluginSettings({ environmentId, input: { pluginId } }) : null,
  );
  const change = useAtomCommand(serverEnvironment.changePluginSettings, { reportFailure: false });
  const run = async (input: PluginSettingsChangeInput) =>
    pluginCommandProblem(await change({ environmentId, input }), m);
  if (!allowed || !query.data) {
    return (
      <Text className="px-2 text-sm text-foreground-muted">
        {!allowed
          ? gt`This connection can't manage providers, so it can't see this plugin's options.`
          : (query.error ?? gt`Loading options…`)}
      </Text>
    );
  }
  const settings = query.data;
  const scalars = settings.fields.flatMap((field) => (field.type === "list" ? [] : [field]));
  const lists = settings.fields.flatMap((field) => (field.type === "list" ? [field] : []));
  return (
    <>
      {scalars.length > 0 ? (
        <PluginForm
          environmentId={environmentId}
          title={gt`Options`}
          fields={providerFormFields(scalars, settings.values)}
          disabled={disabled}
          onSave={async (values) => {
            for (const [key, value] of Object.entries(values)) {
              const problem = await run({ action: "set", pluginId, key, value });
              if (problem !== null) return problem;
            }
            return null;
          }}
        />
      ) : null}
      {lists.map((field) => (
        <OptionList
          key={field.key}
          environmentId={environmentId}
          pluginId={pluginId}
          field={field}
          rows={settings.lists[field.key] ?? []}
          disabled={disabled}
          run={run}
        />
      ))}
    </>
  );
}

/** One form per saved entry, and one more while an entry is being added. */
function OptionList(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
  readonly field: ListField;
  readonly rows: PluginSettings["lists"][string];
  readonly disabled: boolean;
  readonly run: (input: PluginSettingsChangeInput) => Promise<string | null>;
}) {
  const { environmentId, pluginId, field, rows, disabled, run } = props;
  const gt = useGT();
  const m = useMessages();
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const change = useAtomCommand(serverEnvironment.changePluginSettings, { reportFailure: false });
  const test = async (rowId: string, name: string) => {
    setBusy(rowId);
    const result = await change({ environmentId, input: { action: "test", pluginId, rowId } });
    setBusy(null);
    const answer = result._tag === "Success" ? result.value.test : undefined;
    Dialog.alert(
      name,
      answer
        ? [answer.message, answer.details].filter(Boolean).join("\n\n")
        : (pluginCommandProblem(result, m) ?? gt`The test gave no result.`),
    );
  };
  const remove = (rowId: string, name: string) =>
    void Dialog.confirm({
      title: gt`Remove ${{ name }}?`,
      message: gt`Accounts that use it stop working with it.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () =>
        void run({ action: "removeRow", pluginId, list: field.key, rowId }).then((problem) => {
          if (problem !== null) Dialog.alert(gt`Could not remove ${{ name }}`, problem);
        }),
    });
  return (
    <>
      {rows.map((row) => {
        const named = row.values[field.displayNameField];
        const name = typeof named === "string" && named ? named : field.label;
        return (
          <PluginForm
            key={row.rowId}
            environmentId={environmentId}
            title={rows.length > 1 || name !== field.label ? `${field.label} · ${name}` : name}
            fields={providerFormFields(field.fields, row.values)}
            disabled={disabled}
            whole
            onSave={(values) =>
              run({ action: "updateRow", pluginId, list: field.key, rowId: row.rowId, values })
            }
          >
            {field.testable ? (
              <ListActionRow
                key="test"
                icon="arrow.clockwise"
                label={gt`Test ${{ name }}`}
                loading={busy === row.rowId}
                disabled={disabled}
                onPress={() => void test(row.rowId, name)}
              />
            ) : null}
            <ListActionRow
              key="remove"
              icon="trash"
              tone="danger"
              label={gt`Remove ${{ name }}`}
              disabled={disabled}
              onPress={() => remove(row.rowId, name)}
            />
          </PluginForm>
        );
      })}
      {adding ? (
        <PluginForm
          environmentId={environmentId}
          title={gt`New entry in ${{ list: field.label }}`}
          fields={providerFormFields(field.fields, {})}
          disabled={disabled}
          whole
          onSave={async (values) => {
            const problem = await run({ action: "addRow", pluginId, list: field.key, values });
            if (problem === null) setAdding(false);
            return problem;
          }}
        >
          <ListActionRow
            key="cancel"
            icon="xmark"
            label={gt`Cancel`}
            onPress={() => setAdding(false)}
          />
        </PluginForm>
      ) : (
        <SettingsSection footer={field.description}>
          <ListActionRow
            icon="plus"
            label={gt`Add to ${{ list: field.label }}`}
            disabled={disabled}
            onPress={() => setAdding(true)}
          />
        </SettingsSection>
      )}
    </>
  );
}

function PluginForm(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly footer?: string | undefined;
  readonly fields: ReadonlyArray<PluginFormField>;
  readonly disabled: boolean;
  /** Saves switches with the rest of the form instead of at once. */
  readonly whole?: boolean;
  readonly onSave: SaveForm;
  readonly clearLabel?: (label: string) => string;
  readonly children?: ReactNode;
}) {
  const { environmentId, fields, whole = false } = props;
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  // Only what was edited, so a value another client saves still shows in the rest.
  const [edits, setEdits] = useState<PluginFormDraft>({});
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const draft = { ...pluginFormDraft(fields), ...edits };
  const disabled = props.disabled || saving;
  const sources = (saved: Parameters<typeof settingSecretSources>[1]) =>
    settingSecretSources(config, saved, m);
  const edit = (key: string, value: PluginFormDraft[string]) => {
    setProblem(undefined);
    setEdits((current) => ({ ...current, [key]: value }));
  };
  const submit = async (values: PluginFormValues, settled: (key: string) => boolean) => {
    setSaving(true);
    setProblem(undefined);
    const refused = await props.onSave(values);
    setSaving(false);
    if (refused === null)
      setEdits((current) =>
        Object.fromEntries(Object.entries(current).filter(([key]) => !settled(key))),
      );
    else setProblem(refused);
  };
  const save = () => {
    Keyboard.dismiss();
    const settled = settlePluginForm(fields, draft, sources, m);
    if (settled.problem !== undefined) setProblem(settled.problem);
    else if (Object.keys(settled.values).length === 0) setEdits({});
    else void submit(settled.values, () => true);
  };
  const footer = pluginFormNotes(fields, props.footer);
  return (
    <SettingsSection separated title={props.title} problem={problem} footer={footer}>
      {fields.map((field) => {
        const { key, label } = field;
        const clear =
          field.clearable && !disabled ? (
            <ListActionRow
              icon="arrow.uturn.backward"
              label={props.clearLabel?.(label) ?? gt`Clear ${{ field: label }}`}
              onPress={() => void submit({ [key]: null }, (edited) => edited === key)}
            />
          ) : null;
        if (field.kind === "boolean")
          return (
            <Fragment key={key}>
              <SettingsSwitchRow
                label={label}
                value={draft[key] === true}
                disabled={disabled}
                onValueChange={(value) =>
                  whole
                    ? edit(key, value)
                    : void submit({ [key]: value }, (edited) => edited === key)
                }
              />
              {clear}
            </Fragment>
          );
        if (field.kind !== "secret")
          return (
            <Fragment key={key}>
              <ListInputRow
                label={label}
                keyboard="verbatim"
                placeholder={field.placeholder}
                multiline={field.multiline}
                disabled={disabled}
                value={draftText(draft, key)}
                onChangeText={(text) => edit(key, text)}
              />
              {clear}
            </Fragment>
          );
        const reference = isSecretReference(field.saved) ? field.saved : undefined;
        const available = sources(reference);
        const secret = draftSecret(draft, key);
        const source = available.find(({ id }) => id === secret.sourceId);
        const typed = field.referenceOnly ? [] : [{ id: "", title: gt`Typed here` }];
        return (
          <Fragment key={key}>
            {available.length > 0 ? (
              <SettingsSelectRow
                label={gt`${{ setting: label }} source`}
                value={source?.label ?? (field.referenceOnly ? gt`Not set` : gt`Typed here`)}
                actions={
                  disabled
                    ? []
                    : [...typed, ...available.map(({ id, label: title }) => ({ id, title }))]
                }
                onSelect={(id) =>
                  edit(key, {
                    sourceId: available.find((entry) => entry.id === id)?.id ?? null,
                    text: "",
                  })
                }
              />
            ) : null}
            {field.referenceOnly && !source ? (
              available.length > 0 ? null : (
                <Text className="px-4 py-3 text-base text-foreground-muted">
                  {gt`${{ setting: label }} needs a secret provider on this environment.`}
                </Text>
              )
            ) : (
              <ListInputRow
                key={secret.sourceId ?? "value"}
                label={label}
                keyboard="verbatim"
                secret={secret.sourceId === null}
                stored={secret.sourceId === null && isSavedPluginSecret(field.saved)}
                saving={saving}
                placeholder={source?.referencePlaceholder ?? field.placeholder}
                disabled={disabled}
                value={secret.text}
                onChangeText={(text) => edit(key, { ...secret, text })}
              />
            )}
            {clear}
          </Fragment>
        );
      })}
      {Object.keys(edits).length > 0 ? (
        <ListActionRow
          icon="checkmark"
          label={gt`Save`}
          loading={saving}
          disabled={props.disabled}
          onPress={save}
        />
      ) : null}
      {props.children}
    </SettingsSection>
  );
}
