import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  externalHistoryLock,
  externalHistoryUpdateNotice,
  saveExternalHistory,
} from "@t3tools/client-runtime/externalHistory";
import {
  modelEvaluationJudgeModels,
  modelEvaluationJudgeReady,
  modelEvaluationSelectionLabel,
} from "@t3tools/client-runtime/modelEvaluations";
import { agentToolAccess, declaredAgentTools } from "@t3tools/client-runtime/pluginCatalog";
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
  pluginHostSetting,
  pluginHostSurface,
  pluginSettingsTarget,
  pluginSurfaceUsesProjects,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import { settingSecretSources } from "@t3tools/client-runtime/secret-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  textGeneratorDisplayName,
  textGeneratorModelsKey,
} from "@t3tools/client-runtime/text-generators";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginCatalogEntry,
  PluginSettings,
  PluginSettingsChangeInput,
  PluginSettingsField,
} from "@t3tools/contracts/pluginCatalog";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { textGeneratorForSelection, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useState, type ReactNode } from "react";
import { View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { buildModelOptions } from "../modelPicker/modelOptions.ts";
import { PLUGIN_RUNTIME_ROUTES } from "../plugins/runtimeRoutes.ts";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions.ts";
import {
  ActionRow,
  FieldRow,
  Note,
  SETTINGS_SECTION_GAP,
  ToggleRow,
  ValueRow,
} from "./controls.tsx";
import { EvaluationReport } from "./EvaluationReport.tsx";
import { openPluginScreen } from "./openPluginScreen.ts";
import { SelectRow } from "./PluginSelectRow.tsx";
import { SkillsLibrarySection } from "./SkillsLibrarySection.tsx";
import { textGeneratorCommands, textGeneratorModels } from "./TextGeneratorScreens.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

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
  const locale = useFormattingLocale();
  const tools = plugin.agentTools ?? [];
  const [expanded, setExpanded] = useState(false);
  const [picked, setPicked] = useState<ProjectId | null>(null);
  const project = projects.find(({ id }) => id === picked);
  const projectId = project?.id ?? null;
  const surface = pluginHostSurface(config, plugin.pluginId);
  const { settingsPages, screens } = surface;
  const byProject = pluginSurfaceUsesProjects(surface);
  const hostSetting = pluginHostSetting(config, plugin);
  const shown = screens.filter(
    ({ scope, linkOnly }) => !linkOnly && (scope === "environment" || projects.length > 0),
  );
  const pages = settingsPages.filter(
    (page) =>
      config !== null &&
      extensionFormFields(page, projectId, config.settings.extensionSettings).length > 0,
  );
  const pluginPages = usePluginRuntimeContributions(environmentId, "settings.page").filter(
    (page) => page.pluginId === plugin.pluginId,
  );
  const providerOptions =
    plugin.hasSettings && !plugin.accountRequest && !plugin.startsAfterRestart;
  // An empty child would still take the page's gap.
  if (
    tools.length === 0 &&
    pluginPages.length === 0 &&
    !hostSetting &&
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
            detail={tools.length.toLocaleString(locale)}
            accessibilityActionLabel={expanded ? m(msg("Show less")) : m(msg("Show more"))}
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
      {hostSetting === "externalHistory" ? (
        <ExternalHistoryPermission environmentId={environmentId} />
      ) : null}
      {config && hostSetting === "skillsLibrary" ? (
        <SkillsLibrarySection environmentId={environmentId} config={config} />
      ) : null}
      {config && hostSetting === "modelEvaluations" ? (
        <EvaluationSettings environmentId={environmentId} config={config} />
      ) : null}
      {config && hostSetting === "modelEvaluations" ? (
        <EvaluationReport
          environmentId={environmentId}
          enabled={config.settings.enableModelEvaluations}
          active={config.environment.capabilities.modelEvaluations === true}
        />
      ) : null}
      {shown.length > 0 ? (
        <SettingsSectionViews
          sectionId="plugin-screens"
          environmentId={environmentId}
          projectId={projectId}
        >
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
                  openPluginScreen(
                    navigation,
                    pluginSettingsTarget(screen, environmentId, projectId),
                    screen.view,
                  )
                }
              />
            ))}
          </GroupedSection>
        </SettingsSectionViews>
      ) : null}
      {pluginPages.length > 0 ? (
        <GroupedSection separated>
          {pluginPages.map((page) => (
            <GroupedRow
              key={page.id}
              icon="slider.horizontal.3"
              title={page.title}
              chevron
              // Opens for the project chosen above, or the environment.
              onPress={() =>
                navigation.push(PLUGIN_RUNTIME_ROUTES["settings.page"], {
                  environmentId,
                  pluginId: plugin.pluginId,
                  contributionId: page.id,
                  title: page.title,
                  projectId,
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
  const { environmentId } = props;
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const allowed = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope) && allowed;
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (!config) return null;
  const lock = externalHistoryLock({ config, canWrite });
  const save = async (enabled: boolean) => {
    if (pending) return;
    const sending = saveExternalHistory(
      () => readHostAccess(environmentId),
      enabled,
      (patch) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          { environmentId, input: { patch } },
          { reportFailure: false },
        ),
    );
    if (sending === null) return;
    setPending(true);
    setProblem(null);
    const result = await sending;
    setPending(false);
    setProblem(pluginCommandProblem(result, m));
  };
  return (
    <GroupedSection
      problem={problem ?? undefined}
      footer={
        lock === null
          ? m(
              msg(
                "Makes these sources available to this environment's connected clients and agents with thread access. Source files stay in their existing locations.",
              ),
            )
          : m(lock)
      }
    >
      {externalHistoryNeedsUpdate(config) ? <Note>{m(externalHistoryUpdateNotice)}</Note> : null}
      <ToggleRow
        title={m(msg("Allow external history search"))}
        value={config.settings.externalHistory.enabled}
        disabled={pending || lock !== null}
        onChange={(next) => void save(next)}
      />
    </GroupedSection>
  );
}

/** The environment's settings and this connection's access as they are now, for a save. */
const readHostAccess = (environmentId: EnvironmentId) => ({
  config: appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
  canWrite:
    readEnvironmentScope(environmentId, AuthSettingsWriteScope) &&
    appAtomRegistry.get(serverEnvironment.updateSettings.permissionAtom(environmentId)),
});

function useHostSettings(environmentId: EnvironmentId) {
  const m = useMessages();
  const policy = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.managedPolicy,
  );
  const allowed = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope) && allowed;
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const lock = (path: string) =>
    isManagedSettingPath(policy, path)
      ? m(msg`Managed by ${{ organization: policy?.organization }}.`)
      : canWrite
        ? undefined
        : m(msg("This connection cannot change environment settings."));
  /**
   * Checks again when it sends, against the settings and access as they are now, so a policy or
   * grant revoked after the control rendered still wins. Settings that have not loaded deny it.
   */
  const save = async (path: string, patch: ServerSettingsPatch) => {
    if (pending) return;
    const now = readHostAccess(environmentId);
    if (!now.config || isManagedSettingPath(now.config.managedPolicy, path) || !now.canWrite)
      return;
    setPending(true);
    setProblem(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false },
    );
    setPending(false);
    setProblem(pluginCommandProblem(result, m));
  };
  return { pending, problem: problem ?? undefined, lock, save };
}

function EvaluationSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly config: ServerConfig;
}) {
  const { environmentId, config } = props;
  const { settings } = config;
  const m = useMessages();
  const { pending, problem, lock, save } = useHostSettings(environmentId);
  const consentLock = lock("enableModelEvaluations");
  const judgeLock = lock("modelEvaluationModelSelection");
  const canList = useAtomValue(
    serverEnvironment.listTextGeneratorModels.permissionAtom(environmentId),
  );
  const apis =
    canList && judgeLock === undefined
      ? Object.entries(settings.textGenerators).flatMap(([key, generator]) => {
          if (!generator.enabled) return [];
          const id = ProviderInstanceId.make(key);
          return [
            {
              id,
              label: textGeneratorDisplayName(generator, m),
              key: textGeneratorModelsKey(environmentId, id, generator),
            },
          ];
        })
      : [];
  const lists = useAtomValue(
    textGeneratorModels.catalogAtom(JSON.stringify(apis.map(({ key }) => key))),
  );
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState<ReadonlyArray<string>>([]);
  const refresh = async () => {
    setRefreshing(true);
    const results = await Promise.all(
      apis.map(async ({ id }) => {
        const result = await textGeneratorCommands.listModels({
          environmentId,
          input: { id, refresh: true },
        });
        textGeneratorCommands.rereadModels(environmentId, id);
        return result;
      }),
    );
    setFailed(apis.flatMap(({ key }, index) => (results[index]?._tag === "Failure" ? [key] : [])));
    setRefreshing(false);
  };
  const failures = apis.flatMap(({ key, label }, index) =>
    lists[index]?._tag === "Failure" || failed.includes(key) ? [label] : [],
  );
  const selected = settings.modelEvaluationModelSelection;
  const judge = selected ?? settings.textGenerationModelSelection;
  const canJudge = modelEvaluationJudgeModels(config);
  const models = [
    ...buildModelOptions(config, judge, null).filter(({ selection }) => canJudge(selection)),
    ...apis.flatMap(({ id: instanceId, label }, index) =>
      AsyncResult.getOrElse(lists[index]!, () => []).map((model) => ({
        key: `${instanceId}:${model.id}`,
        label: model.name,
        providerLabel: label,
        selection: { instanceId, model: model.id },
      })),
    ),
  ];
  const judgeKey = `${judge.instanceId}:${judge.model}`;
  const selectedKey = selected === null ? "default" : judgeKey;
  const judgeReady =
    modelEvaluationJudgeReady(config) &&
    (textGeneratorForSelection(settings, judge.instanceId) !== undefined ||
      models.some(({ key }) => key === judgeKey));
  const label = m(msg("Judge model"));
  const value = modelEvaluationSelectionLabel(judge);
  const disabled = pending || judgeLock !== undefined;
  return (
    <GroupedSection
      separated
      problem={problem}
      footer={
        judgeLock ??
        (!judgeReady ? m(msg("Choose an available judge before enabling.")) : undefined)
      }
    >
      <ToggleRow
        title={m(msg("Blind model evaluations"))}
        description={
          consentLock ??
          (settings.pausePluginGeneration
            ? m(msg("Paused for all plugins."))
            : m(msg("Each evaluation uses an additional model call.")))
        }
        value={settings.enableModelEvaluations}
        disabled={
          pending || consentLock !== undefined || (!settings.enableModelEvaluations && !judgeReady)
        }
        onChange={(enabled) => {
          if (consentLock === undefined && (!enabled || judgeReady))
            void save("enableModelEvaluations", { enableModelEvaluations: enabled });
        }}
      />
      <ValueRow
        label={label}
        value={value}
        wrap
        chevron="menu"
        disabled={disabled || (selected === null && models.length === 0)}
        menu={
          <MenuOverlay
            accessibilityTitle={`${label}, ${value}`}
            items={[
              {
                id: "default",
                title: m(msg("Use text generation model")),
                subtitle: modelEvaluationSelectionLabel(settings.textGenerationModelSelection),
                group: "",
                on: selected === null,
              },
              ...models.map(({ key, label, providerLabel }) => ({
                id: key,
                title: label,
                group: providerLabel,
                on: key === selectedKey,
              })),
            ]}
            onSelect={(key) => {
              if (disabled || key === selectedKey) return;
              const next =
                key === "default" ? null : models.find((model) => model.key === key)?.selection;
              if (next !== undefined)
                void save("modelEvaluationModelSelection", { modelEvaluationModelSelection: next });
            }}
          />
        }
      />
      {apis.length > 0 ? (
        <ActionRow
          icon="arrow.clockwise"
          title={m(msg("Refresh API models"))}
          busyTitle={m(msg("Loading API models…"))}
          busy={refreshing || lists.some((result) => result.waiting)}
          problem={
            failures.length
              ? `${m(msg("Couldn't load the models"))} · ${failures.join(", ")}`
              : undefined
          }
          onPress={() => void refresh()}
        />
      ) : null}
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
        <SettingsSectionViews sectionId="plugin-options" environmentId={environmentId}>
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
        </SettingsSectionViews>
      ) : null}
      {lists.map((field) => (
        <SettingsSectionViews
          key={field.key}
          sectionId={`plugin-option-${field.key}`}
          environmentId={environmentId}
        >
          <OptionList
            key={field.key}
            environmentId={environmentId}
            pluginId={pluginId}
            field={field}
            rows={settings.lists[field.key] ?? []}
            disabled={disabled}
            run={run}
          />
        </SettingsSectionViews>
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
