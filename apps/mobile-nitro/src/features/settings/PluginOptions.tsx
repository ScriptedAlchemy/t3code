import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  EXTERNAL_HISTORY_PLUGIN_ID,
  externalHistoryUpdateNotice,
} from "@t3tools/client-runtime/externalHistory";
import {
  MODEL_EVALUATIONS_PLUGIN_ID,
  modelEvaluationJudgeReady,
} from "@t3tools/client-runtime/modelEvaluations";
import {
  agentToolAccess,
  declaredAgentTools,
  SKILLS_LIBRARY_PLUGIN_ID,
} from "@t3tools/client-runtime/pluginCatalog";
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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginCatalogEntry,
  PluginSettings,
  PluginSettingsChangeInput,
  PluginSettingsField,
} from "@t3tools/contracts/pluginCatalog";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useState, type ReactNode } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { ActionRow, FieldRow, Note, SETTINGS_SECTION_GAP, ToggleRow } from "./controls.tsx";
import { SelectRow } from "./PluginSelectRow.tsx";

type ListField = Extract<PluginSettingsField, { readonly type: "list" }>;

/** Saves what changed and returns what went wrong, for the user, or null. */
type SaveForm = (values: PluginFormValues) => Promise<string | null>;

/** apps/mobile's PluginOptions: what an installed plugin lets the user open and set. */
export function PluginOptions(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginCatalogEntry;
}) {
  const { environmentId, plugin } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) =>
      project.environmentId === environmentId && !project.isScratch && project.archivedAt == null,
  );
  const tools = plugin.agentTools ?? [];
  const [expanded, setExpanded] = useState(false);
  const [picked, setPicked] = useState<ProjectId | null>(null);
  const project = projects.find(({ id }) => id === picked);
  const projectId = project?.id ?? null;
  const surface = pluginHostSurface(config, plugin.pluginId);
  const { settingsPages, screens } = surface;
  const byProject = pluginSurfaceUsesProjects(surface);
  const judgeReady = config !== null && modelEvaluationJudgeReady(config);
  const shown = screens.filter(
    ({ scope, linkOnly }) => !linkOnly && (scope === "environment" || projects.length > 0),
  );
  const hostSwitch =
    (plugin.pluginId === EXTERNAL_HISTORY_PLUGIN_ID &&
      config?.environment.capabilities.externalHistory === 1) ||
    (plugin.pluginId === SKILLS_LIBRARY_PLUGIN_ID &&
      config?.environment.capabilities.skillsLibrary === true) ||
    (plugin.pluginId === MODEL_EVALUATIONS_PLUGIN_ID &&
      config?.environment.capabilities.modelEvaluations === true);
  const pages = settingsPages.filter(
    (page) =>
      config !== null &&
      extensionFormFields(page, projectId, config.settings.extensionSettings).length > 0,
  );
  const providerOptions =
    plugin.hasSettings && !plugin.accountRequest && !plugin.startsAfterRestart;
  // An empty child would still take the page's gap.
  if (
    tools.length === 0 &&
    !hostSwitch &&
    shown.length === 0 &&
    pages.length === 0 &&
    !(byProject && projects.length > 0) &&
    !providerOptions
  )
    return null;
  return (
    // One child of the page, so it spaces its own sections.
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {tools.length > 0 ? (
        <GroupedSection separated>
          <GroupedRow
            icon={expanded ? "chevron.up" : "chevron.down"}
            title={m(declaredAgentTools)}
            detail={String(tools.length)}
            onPress={() => setExpanded(!expanded)}
          />
          {expanded
            ? tools.map((tool) => (
                <GroupedRow
                  key={tool.name}
                  title={tool.title}
                  subtitle={`${tool.name}\n${agentToolAccess(tool, m)}`}
                  titleLines={0}
                  subtitleLines={0}
                />
              ))
            : null}
        </GroupedSection>
      ) : null}
      {byProject && projects.length > 0 ? (
        <GroupedSection footer={m(msg("Choose a project to see what this plugin keeps for it."))}>
          <SelectRow
            label={m(msg("Applies to"))}
            selected={projectId ?? ""}
            options={[
              { value: "", label: m(msg("All projects")) },
              ...projects.map(({ id, title }) => ({ value: id, label: title })),
            ]}
            onSelect={(id) => setPicked(projects.find((entry) => entry.id === id)?.id ?? null)}
          />
        </GroupedSection>
      ) : null}
      {plugin.pluginId === EXTERNAL_HISTORY_PLUGIN_ID &&
      config?.environment.capabilities.externalHistory === 1 ? (
        <ExternalHistoryPermission environmentId={environmentId} />
      ) : null}
      {config &&
      plugin.pluginId === SKILLS_LIBRARY_PLUGIN_ID &&
      config.environment.capabilities.skillsLibrary === true ? (
        <HostSwitch
          environmentId={environmentId}
          title={m(msg("Skills library"))}
          footer={m(
            msg("Share skills across providers and accounts. Off restores separate skill folders."),
          )}
          path="skillsLibraryEnabled"
          value={config.settings.skillsLibraryEnabled}
          patch={(skillsLibraryEnabled) => ({ skillsLibraryEnabled })}
        />
      ) : null}
      {config &&
      plugin.pluginId === MODEL_EVALUATIONS_PLUGIN_ID &&
      config.environment.capabilities.modelEvaluations === true ? (
        <HostSwitch
          environmentId={environmentId}
          title={m(msg("Blind model evaluations"))}
          footer={
            judgeReady
              ? m(msg("Each evaluation uses an additional model call."))
              : m(
                  msg(
                    "Choose an available judge in Settings → Plugins on web or desktop before you turn this on.",
                  ),
                )
          }
          path="enableModelEvaluations"
          value={config.settings.enableModelEvaluations}
          blocked={!judgeReady}
          patch={(enableModelEvaluations) => ({ enableModelEvaluations })}
        />
      ) : null}
      {shown.length > 0 ? (
        <GroupedSection separated>
          {shown.map((screen) => (
            <GroupedRow
              key={screen.localId}
              icon="square.grid.2x2"
              title={screen.title}
              {...(screen.description === undefined ? {} : { subtitle: screen.description })}
              chevron
              // It opens once a project is chosen above.
              disabled={screen.scope === "project" && projectId === null}
              onPress={() =>
                navigation.push("PluginView", {
                  environmentId,
                  pluginId: plugin.pluginId,
                  screenId: screen.localId,
                  ...(screen.scope === "project" && projectId ? { projectId } : {}),
                })
              }
            />
          ))}
        </GroupedSection>
      ) : null}
      {pages.map((page) => (
        <ExtensionPage
          key={`${page.id}:${projectId ?? ""}`}
          environmentId={environmentId}
          page={page}
          projectId={projectId}
        />
      ))}
      {providerOptions ? (
        <ProviderOptions
          environmentId={environmentId}
          pluginId={plugin.pluginId}
          disabled={plugin.installed?.enabled !== true}
        />
      ) : null}
    </View>
  );
}

/** apps/mobile's ExternalHistory switch. The server refuses every search and read while it is off. */
function ExternalHistoryPermission(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  if (!config) return null;
  return (
    <HostSwitch
      environmentId={props.environmentId}
      title={m(msg("Allow external history search"))}
      footer={m(
        msg(
          "Makes these sources available to this environment's connected clients and agents with thread access. Source files stay in their existing locations.",
        ),
      )}
      path="externalHistory.enabled"
      value={config.settings.externalHistory.enabled}
      patch={(enabled) => ({ externalHistory: { enabled } })}
    >
      {externalHistoryNeedsUpdate(config) ? <Note>{m(externalHistoryUpdateNotice)}</Note> : null}
    </HostSwitch>
  );
}

/** A switch that T3 Code itself keeps for a plugin, on the page of that plugin. */
function HostSwitch(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly footer: string;
  /** The setting's path, which an administrator can lock. */
  readonly path: string;
  readonly value: boolean;
  /** It can be turned off but not on. */
  readonly blocked?: boolean;
  readonly patch: (value: boolean) => ServerSettingsPatch;
  readonly children?: ReactNode;
}) {
  const { environmentId, value } = props;
  const m = useMessages();
  const policy = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.managedPolicy,
  );
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const managed = isManagedSettingPath(policy, props.path);
  const save = async (next: boolean) => {
    setPending(true);
    setProblem(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: props.patch(next) } },
      { reportFailure: false },
    );
    setPending(false);
    setProblem(pluginCommandProblem(result, m));
  };
  return (
    <GroupedSection
      problem={problem ?? undefined}
      footer={
        managed
          ? m(msg`Managed by ${{ organization: policy?.organization }}.`)
          : canWrite
            ? props.footer
            : m(msg("This connection cannot change environment settings."))
      }
    >
      {props.children}
      <ToggleRow
        title={props.title}
        value={value}
        disabled={managed || !canWrite || pending || (props.blocked === true && !value)}
        onChange={(next) => void save(next)}
      />
    </GroupedSection>
  );
}

function ExtensionPage(props: {
  readonly environmentId: EnvironmentId;
  readonly page: ReturnType<typeof pluginHostSurface>["settingsPages"][number];
  readonly projectId: ProjectId | null;
}) {
  const { environmentId, page, projectId } = props;
  const m = useMessages();
  const saved = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  if (!saved) return null;
  const fields = extensionFormFields(page, projectId, saved.extensionSettings);
  if (fields.length === 0) return null;
  const save: SaveForm = async (values) =>
    pluginCommandProblem(
      await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch: extensionSettingsPatch(page.id, projectId, values) } },
        { reportFailure: false },
      ),
      m,
    );
  return (
    <PluginForm
      environmentId={environmentId}
      title={page.title}
      footer={canWrite ? undefined : m(msg("This connection cannot change environment settings."))}
      fields={fields}
      disabled={!canWrite}
      onSave={save}
      clearLabel={(label) => m(msg`Reset ${{ setting: label }}`)}
    />
  );
}

const changeOptions = (environmentId: EnvironmentId, input: PluginSettingsChangeInput) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.changePluginSettings,
    { environmentId, input },
    { reportFailure: false },
  );

function ProviderOptions(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  // Reading needs the same grant as changing, so a connection without it asks for nothing.
  const allowed = useAtomValue(
    serverEnvironment.changePluginSettings.permissionAtom(props.environmentId),
  );
  return allowed ? (
    <LoadedProviderOptions {...props} />
  ) : (
    <Note>
      {m(msg("This connection can't manage providers, so it can't see this plugin's options."))}
    </Note>
  );
}

function LoadedProviderOptions(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
  readonly disabled: boolean;
}) {
  const { environmentId, pluginId, disabled } = props;
  const m = useMessages();
  const result = useAtomValue(
    serverEnvironment.pluginSettings({ environmentId, input: { pluginId } }),
  );
  const settings = AsyncResult.getOrElse(result, () => null);
  const run = async (input: PluginSettingsChangeInput) =>
    pluginCommandProblem(await changeOptions(environmentId, input), m);
  if (!settings)
    return (
      <Note>
        {result._tag === "Failure"
          ? (errorDisplayMessage(Cause.squash(result.cause), m) ??
            m(msg("The environment request failed.")))
          : m(msg("Loading options…"))}
      </Note>
    );
  const scalars = settings.fields.flatMap((field) => (field.type === "list" ? [] : [field]));
  const lists = settings.fields.flatMap((field) => (field.type === "list" ? [field] : []));
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {scalars.length > 0 ? (
        <PluginForm
          environmentId={environmentId}
          title={m(msg("Options"))}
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
    </View>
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
  const m = useMessages();
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const test = async (rowId: string, name: string) => {
    setBusy(rowId);
    const result = await changeOptions(environmentId, { action: "test", pluginId, rowId });
    setBusy(null);
    const answer = result._tag === "Success" ? result.value.test : undefined;
    void showAlert(
      name,
      answer
        ? [answer.message, answer.details].filter(Boolean).join("\n\n")
        : (pluginCommandProblem(result, m) ?? m(msg("The test gave no result."))),
    );
  };
  const remove = async (rowId: string, name: string) => {
    const confirmed = await confirmAlert({
      title: m(msg`Remove ${{ name }}?`),
      message: m(msg("Accounts that use it stop working with it.")),
      confirmTitle: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    const problem = await run({ action: "removeRow", pluginId, list: field.key, rowId });
    if (problem !== null) void showAlert(m(msg`Could not remove ${{ name }}`), problem);
  };
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {rows.map((row) => {
        const named = row.values[field.displayNameField];
        const name = typeof named === "string" && named ? named : field.label;
        return (
          <PluginForm
            key={row.rowId}
            environmentId={environmentId}
            title={name === field.label ? name : `${field.label} · ${name}`}
            fields={providerFormFields(field.fields, row.values)}
            disabled={disabled}
            whole
            onSave={(values) =>
              run({ action: "updateRow", pluginId, list: field.key, rowId: row.rowId, values })
            }
          >
            {field.testable ? (
              <ActionRow
                key="test"
                icon="arrow.clockwise"
                title={m(msg`Test ${{ name }}`)}
                busy={busy === row.rowId}
                spinner
                disabled={disabled}
                onPress={() => void test(row.rowId, name)}
              />
            ) : null}
            <ActionRow
              key="remove"
              icon="trash"
              destructive
              title={m(msg`Remove ${{ name }}`)}
              disabled={disabled}
              onPress={() => void remove(row.rowId, name)}
            />
          </PluginForm>
        );
      })}
      {adding ? (
        <PluginForm
          environmentId={environmentId}
          title={m(msg`New entry in ${{ list: field.label }}`)}
          fields={providerFormFields(field.fields, {})}
          disabled={disabled}
          whole
          onSave={async (values) => {
            const problem = await run({ action: "addRow", pluginId, list: field.key, values });
            if (problem === null) setAdding(false);
            return problem;
          }}
        >
          <ActionRow
            key="cancel"
            icon="xmark"
            title={m(msg("Cancel"))}
            onPress={() => setAdding(false)}
          />
        </PluginForm>
      ) : (
        <GroupedSection {...(field.description === undefined ? {} : { footer: field.description })}>
          <ActionRow
            icon="plus"
            title={m(msg`Add to ${{ list: field.label }}`)}
            disabled={disabled}
            onPress={() => setAdding(true)}
          />
        </GroupedSection>
      )}
    </View>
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
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  // Only what was edited, so a value another client saves still shows in the rest.
  const [edits, setEdits] = useState<PluginFormDraft>({});
  // The inputs are uncontrolled: a new key shows the saved text again.
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const saved = pluginFormDraft(fields);
  const draft = { ...saved, ...edits };
  const disabled = props.disabled || saving;
  const sources = (reference: Parameters<typeof settingSecretSources>[1]) =>
    settingSecretSources(config, reference, m);
  const edit = (key: string, value: PluginFormDraft[string]) => {
    setProblem(undefined);
    setEdits((current) => ({ ...current, [key]: value }));
  };
  const submit = async (values: PluginFormValues, settled: (key: string) => boolean) => {
    setSaving(true);
    setProblem(undefined);
    const refused = await props.onSave(values);
    setSaving(false);
    if (refused !== null) {
      setProblem(refused);
      return;
    }
    setEdits((current) =>
      Object.fromEntries(Object.entries(current).filter(([key]) => !settled(key))),
    );
    setRevision((current) => current + 1);
  };
  const save = () => {
    const settled = settlePluginForm(fields, draft, sources, m);
    if (settled.problem !== undefined) setProblem(settled.problem);
    else if (Object.keys(settled.values).length === 0) setEdits({});
    else void submit(settled.values, () => true);
  };
  const footer = pluginFormNotes(fields, props.footer);
  const rows = fields.flatMap((field) => {
    const { key, label } = field;
    const clear =
      field.clearable && !disabled ? (
        <ActionRow
          key={`${key}:clear`}
          icon="arrow.uturn.backward"
          title={props.clearLabel?.(label) ?? m(msg`Clear ${{ field: label }}`)}
          onPress={() => void submit({ [key]: null }, (edited) => edited === key)}
        />
      ) : null;
    if (field.kind === "boolean")
      return [
        <ToggleRow
          key={key}
          title={label}
          value={draft[key] === true}
          disabled={disabled}
          onChange={(value) =>
            whole ? edit(key, value) : void submit({ [key]: value }, (edited) => edited === key)
          }
        />,
        clear,
      ];
    if (field.kind !== "secret")
      return [
        <FieldRow
          // Another client's value replaces the text only while nothing was typed here.
          key={`${key}:${revision}:${key in edits ? "" : draftText(saved, key)}`}
          label={label}
          {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
          verbatim
          multiline={field.multiline}
          disabled={disabled}
          defaultValue={draftText(draft, key)}
          onChange={(text) => edit(key, text)}
        />,
        clear,
      ];
    const reference = isSecretReference(field.saved) ? field.saved : undefined;
    const available = sources(reference);
    const secret = draftSecret(draft, key);
    const source = available.find(({ id }) => id === secret.sourceId);
    return [
      available.length > 0 ? (
        <SelectRow
          key={`${key}:source`}
          label={m(msg`${{ setting: label }} source`)}
          selected={source?.id ?? ""}
          options={[
            {
              value: "",
              label: field.referenceOnly ? m(msg("Not set")) : m(msg("Typed here")),
            },
            ...available.map((entry) => ({ value: entry.id, label: entry.label })),
          ]}
          disabled={disabled}
          onSelect={(id) =>
            edit(key, {
              sourceId: available.find((entry) => entry.id === id)?.id ?? null,
              text: "",
            })
          }
        />
      ) : null,
      field.referenceOnly && !source ? (
        available.length > 0 ? null : (
          <GroupedRow
            key={key}
            title={m(msg`${{ setting: label }} needs a secret provider on this environment.`)}
            disabled
          />
        )
      ) : (
        <FieldRow
          key={`${key}:${revision}:${secret.sourceId ?? "value"}`}
          label={label}
          placeholder={source?.referencePlaceholder ?? field.placeholder ?? ""}
          verbatim
          secret={secret.sourceId === null}
          stored={secret.sourceId === null && isSavedPluginSecret(field.saved)}
          disabled={disabled}
          defaultValue={secret.text}
          onChange={(text) => edit(key, { ...secret, text })}
        />
      ),
      clear,
    ];
  });
  return (
    <GroupedSection
      separated
      title={props.title}
      problem={problem}
      {...(footer === undefined ? {} : { footer })}
    >
      {rows}
      {Object.keys(edits).length > 0 ? (
        <ActionRow
          key="save"
          icon="checkmark"
          title={m(msg("Save"))}
          busyTitle={m(msg("Saving…"))}
          busy={saving}
          spinner
          disabled={props.disabled}
          onPress={save}
        />
      ) : null}
      {props.children}
    </GroupedSection>
  );
}
