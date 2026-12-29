import { T, Var, useGT, useMessages } from "gt-react-native";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelEvaluationGuidance } from "@t3tools/contracts/modelEvaluation";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  textGeneratorForSelection,
  type ServerSettingsPatch,
  type TextGeneratorConfig,
} from "@t3tools/contracts/settings";
import {
  MODEL_EVALUATIONS_PLUGIN_ID,
  modelEvaluationGuidanceKey,
  modelEvaluationOptOutsAtom,
  modelEvaluationScoreRows,
  modelEvaluationScoreSummary,
  modelEvaluationSelectionLabel,
  modelEvaluationsInactiveNotice,
  modelEvaluationsNeedPlugin,
  modelEvaluationsShown,
  isModelEvaluationJudge,
} from "@t3tools/client-runtime/modelEvaluations";
import { pluginGenerationPausedLabel } from "@t3tools/client-runtime/pluginGeneration";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { textGeneratorModelsKey } from "@t3tools/client-runtime/text-generators";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import {
  buildModelMenuActions,
  buildModelOptions,
  groupByProvider,
  type ModelOption,
} from "../../lib/modelOptions";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { modelEvaluations } from "../../state/modelEvaluations";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { textGeneratorCommands, textGeneratorModels } from "./textGenerators";

export function ModelEvaluationSettings() {
  const { selectedTargets, selectedProjectKey, projectGroups } = useSettingsEnvironmentFilter();
  const optOuts = useAtomValue(modelEvaluationOptOutsAtom);
  const shown = selectedTargets.filter((target) =>
    modelEvaluationsShown(target.environmentId, target.serverConfig, optOuts),
  );
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  if (shown.length === 0) return null;
  return (
    <View className="gap-4">
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Scores completed tasks to build project guidance. Model and provider labels are removed
          before judging.
        </T>
      </Text>
      {shown.length !== selectedTargets.length ? (
        <Text className="px-2 text-sm text-foreground-muted">
          <T>Connect or update an environment to use model evaluations.</T>
        </Text>
      ) : null}
      {shown.map((target) => (
        <EnvironmentEvaluationSettings
          key={target.environmentId}
          environmentId={target.environmentId}
          label={target.label}
          scopedProjectId={
            selectedProject?.members.find(
              (member) => member.project.environmentId === target.environmentId,
            )?.project.id ?? null
          }
          projectSelected={selectedProjectKey !== null}
        />
      ))}
    </View>
  );
}

export function EnvironmentEvaluationSettings(props: {
  environmentId: EnvironmentId;
  label: string;
  scopedProjectId: ProjectId | null;
  projectSelected: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, label } = props;
  const config = useEnvironmentServerConfig(environmentId);
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const navigation = useNavigation();
  const setOptOuts = useAtomSet(modelEvaluationOptOutsAtom);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [chosenProjectId, setChosenProjectId] = useState<ProjectId | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [failedRefreshes, setFailedRefreshes] = useState<ReadonlySet<string>>(new Set());
  const canListModels = useAtomValue(
    serverEnvironment.listTextGeneratorModels.permissionAtom(environmentId),
  );
  const apiJudges = (
    canListModels && config !== null
      ? (Object.entries(config.settings.textGenerators) as Array<
          [ProviderInstanceId, TextGeneratorConfig]
        >)
      : []
  ).filter(([, generator]) => generator.enabled);
  const apiKeys = apiJudges.map(([id, generator]) =>
    textGeneratorModelsKey(environmentId, id, generator),
  );
  const apiModelLists = useAtomValue(textGeneratorModels.catalogAtom(JSON.stringify(apiKeys)));
  const refreshApiModels = async () => {
    setRefreshing(true);
    await Promise.all(
      apiJudges.map(async ([id], index) => {
        const result = await textGeneratorCommands.listModels({
          environmentId,
          input: { id, refresh: true },
        });
        textGeneratorCommands.rereadModels(environmentId, id);
        // The reread can succeed from the server's old list, so the failure is kept here.
        setFailedRefreshes((current) => {
          const next = new Set(current);
          if (result._tag === "Failure") next.add(apiKeys[index]!);
          else next.delete(apiKeys[index]!);
          return next;
        });
      }),
    );
    setRefreshing(false);
  };
  if (config === null) return null;
  const readOnly = saving || !canWrite || props.projectSelected;
  const project =
    projects.find(
      (item) => item.id === (props.projectSelected ? props.scopedProjectId : chosenProjectId),
    ) ?? null;
  const settings = config.settings;
  const active = config.environment.capabilities.modelEvaluations === true;
  const needsPlugin = modelEvaluationsNeedPlugin(config);
  const selection = settings.modelEvaluationModelSelection ?? settings.textGenerationModelSelection;
  const capable = new Set(
    config.providers.filter(isModelEvaluationJudge).map((provider) => provider.instanceId),
  );
  const listedApiModels = apiModelLists.map((result) => AsyncResult.getOrElse(result, () => []));
  const apiModelsLoading = refreshing || apiModelLists.some((result) => result.waiting);
  const failedApis = apiJudges.flatMap(([, generator], index) =>
    apiModelLists[index]?._tag === "Failure" || failedRefreshes.has(apiKeys[index]!)
      ? [generator.label || generator.baseUrl]
      : [],
  );
  const models = [
    ...buildModelOptions(config, selection, undefined, null).filter(
      (model) =>
        capable.has(model.selection.instanceId) &&
        !model.isUnavailable &&
        textGeneratorForSelection(settings, model.selection.instanceId) === undefined,
    ),
    ...apiJudges.flatMap(([instanceId, generator], index) =>
      (listedApiModels[index] ?? []).map((model): ModelOption => ({
        key: `${instanceId}:${model.id}`,
        slug: model.id,
        label: model.name,
        subtitle: "",
        providerKey: instanceId,
        providerLabel: generator.label || generator.baseUrl,
        providerDriver: generator.kind,
        isDefault: false,
        isLegacy: false,
        capabilities: null,
        selection: { instanceId, model: model.id },
      })),
    ),
  ];
  const selectedProvider = config.providers.find(
    (provider) => provider.instanceId === selection.instanceId,
  );
  const selectedApi = textGeneratorForSelection(settings, selection.instanceId);
  const judgeAvailable =
    selectedApi !== undefined
      ? selectedApi.enabled
      : selectedProvider?.installed === true &&
        selectedProvider.status !== "error" &&
        selectedProvider.auth.status !== "unauthenticated" &&
        selectedProvider.availability !== "unavailable" &&
        models.some(
          (model) =>
            model.selection.instanceId === selection.instanceId &&
            model.selection.model === selection.model,
        );
  const write = async (patch: ServerSettingsPatch) => {
    if (readOnly) return;
    setSaving(true);
    const result = await update({ environmentId, input: { patch } });
    setSaving(false);
    if (result._tag === "Failure")
      Dialog.alert(gt`Could not save model evaluations`, String(squashAtomCommandFailure(result)));
  };
  const disabledFor = (key: string) => readOnly || isManagedSettingPath(config.managedPolicy, key);
  const paused = pluginGenerationPausedLabel([{ label, settings }], m);
  const actions: MenuAction[] = [
    {
      id: "default",
      title: gt`Use text generation model`,
      state: settings.modelEvaluationModelSelection === null ? "on" : undefined,
    },
    ...buildModelMenuActions(groupByProvider(models), selection, m),
  ];
  return (
    <SettingsSection
      title={gt`Model evaluations · ${{
        environment: label,
      }}`}
    >
      {active ? null : (
        <SettingsRow
          icon="exclamationmark.triangle"
          label={gt`Open the plugin on ${{ environment: label }}`}
          value={m(modelEvaluationsInactiveNotice(config))}
          valuePosition="below"
          onPress={() =>
            navigation.navigate("SettingsPlugin", {
              environmentId,
              pluginId: MODEL_EVALUATIONS_PLUGIN_ID,
            })
          }
        />
      )}
      <SettingsSwitchRow
        icon="flask"
        label={gt`Blind model evaluations`}
        subtitle={
          props.projectSelected
            ? gt`Environment-wide setting. Select all projects to change it.`
            : (paused ?? gt`Each evaluation uses an additional model call.`)
        }
        value={settings.enableModelEvaluations}
        disabled={
          disabledFor("enableModelEvaluations") ||
          (!settings.enableModelEvaluations && !(active && judgeAvailable))
        }
        onValueChange={(enabled) => {
          if (enabled && !(active && judgeAvailable)) return;
          if (!enabled && needsPlugin)
            setOptOuts((current) => new Set([...current, environmentId]));
          void write({ enableModelEvaluations: enabled });
        }}
      />
      <EvaluationMenu
        label={gt`Judge model`}
        value={modelEvaluationSelectionLabel(selection)}
        disabled={!active || disabledFor("modelEvaluationModelSelection")}
        actions={actions}
        onSelect={(key) => {
          if (key === "default") {
            void write({ modelEvaluationModelSelection: null });
            return;
          }
          const model = models.find((candidate) => `model:${candidate.key}` === key);
          if (model) void write({ modelEvaluationModelSelection: model.selection });
        }}
      />
      {active && apiJudges.length > 0 ? (
        <View className="gap-2 px-4 py-2">
          {failedApis.length > 0 ? (
            <Text className="text-sm text-foreground-muted">
              <T>
                Could not load models from <Var>{failedApis.join(", ")}</Var>.
              </T>
            </Text>
          ) : null}
          <Button
            label={apiModelsLoading ? gt`Loading API models…` : gt`Refresh API models`}
            tone="text"
            disabled={apiModelsLoading}
            onPress={() => void refreshApiModels()}
          />
        </View>
      ) : null}
      {active && !judgeAvailable ? (
        <Text className="px-4 py-2 text-sm text-foreground-muted">
          <T>Choose an available judge before enabling.</T>
        </Text>
      ) : null}
      <EvaluationMenu
        label={gt`Project guidance`}
        value={project?.title ?? gt`Choose a project`}
        disabled={props.projectSelected || projects.length === 0}
        actions={projects.map((item) => ({
          id: item.id,
          title: item.title,
          state: item.id === project?.id ? "on" : undefined,
        }))}
        onSelect={(id) => {
          const selected = projects.find((item) => item.id === id);
          if (selected) setChosenProjectId(selected.id);
        }}
      />
      {project ? (
        <ProjectEvaluationReport
          key={project.id}
          environmentId={environmentId}
          projectId={project.id}
          projectTitle={project.title}
          enabled={settings.enableModelEvaluations}
          active={active}
        />
      ) : (
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>Choose a project to view its evaluations and guidance.</T>
        </Text>
      )}
    </SettingsSection>
  );
}

function EvaluationMenu(props: {
  label: string;
  value: string;
  disabled: boolean;
  actions: MenuAction[];
  onSelect: (id: string) => void;
}) {
  return (
    <Menu
      actions={props.disabled ? [] : props.actions}
      onPressAction={({ nativeEvent }) => {
        if (!props.disabled) props.onSelect(nativeEvent.event);
      }}
    >
      <RowPressable
        disabled={props.disabled}
        accessibilityRole="button"
        accessibilityLabel={`${props.label}, ${props.value}`}
        accessibilityState={{ disabled: props.disabled }}
        className="gap-1 px-4 py-3"
      >
        <Text className="text-base text-foreground">{props.label}</Text>
        <Text className="text-sm text-foreground-muted">{props.value}</Text>
      </RowPressable>
    </Menu>
  );
}

function ProjectEvaluationReport(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  projectTitle: string;
  enabled: boolean;
  active: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    modelEvaluations.list({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const canClear = useAtomValue(modelEvaluations.clear.permissionAtom(props.environmentId));
  const clear = useAtomCommand(modelEvaluations.clear, { reportFailure: false });
  const [clearing, setClearing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const clearHistory = async () => {
    setClearing(true);
    const result = await clear({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    });
    setClearing(false);
    if (result._tag === "Failure")
      Dialog.alert(gt`Could not clear evaluations`, String(squashAtomCommandFailure(result)));
  };
  return (
    <View className="gap-3 px-4 py-3">
      <View className="flex-row flex-wrap gap-2">
        <Button
          label={gt`Refresh`}
          tone="secondary"
          disabled={clearing || query.isPending}
          onPress={query.refresh}
        />
        <Button
          label={gt`Clear history`}
          tone="text"
          disabled={!canClear || clearing || query.isPending || !query.data?.records.length}
          onPress={() =>
            Dialog.confirm({
              title: gt`Clear evaluations for ${{
                project: props.projectTitle,
              }}?`,
              message: gt`This deletes this project's saved scores and learned guidance.`,
              confirmText: gt`Clear history`,
              destructive: true,
              onConfirm: () => void clearHistory(),
            })
          }
        />
      </View>
      {query.error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {query.error}
        </Text>
      ) : null}
      {query.isPending || clearing ? (
        <Text className="text-sm text-foreground-muted">
          <T>Loading evaluations…</T>
        </Text>
      ) : query.data && !query.error ? (
        <>
          <Text className="text-sm text-foreground-muted">
            <T>
              Up to <Var>{query.data.windowLimit}</Var> evaluations from the past 90 days. Scores
              use 0–4; unknown dimensions stay unscored. Small samples and judge opinions are
              advisory.
            </T>
            {!props.enabled ? (
              <>
                {" "}
                <T>Evaluations are off; saved history is still available.</T>
              </>
            ) : null}
          </Text>
          {query.data.records.length === 0 ? (
            <Text className="text-sm text-foreground-muted">
              {props.active ? (
                <T>
                  No evaluations yet. Complete a task with evaluations enabled to collect scores.
                </T>
              ) : (
                <T>No saved evaluations for this project.</T>
              )}
            </Text>
          ) : null}
          {query.data.guidance.map((guidance) => (
            <GuidanceCard key={modelEvaluationGuidanceKey(guidance)} guidance={guidance} />
          ))}
          {query.data.records.length > 0 ? (
            <Button
              label={
                showHistory
                  ? gt`Hide recent evaluations (${{
                      count: query.data.records.length,
                    }})`
                  : gt`Show recent evaluations (${{
                      count: query.data.records.length,
                    }})`
              }
              tone="text"
              onPress={() => setShowHistory(!showHistory)}
            />
          ) : null}
          {showHistory
            ? query.data.records.map((record) => (
                <View key={record.runId} className="gap-1 border-t border-border-subtle py-3">
                  <Text className="text-sm font-t3-medium text-foreground">
                    {modelEvaluationSelectionLabel(record.modelSelection)}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {record.scope} · {record.status.replaceAll("_", " ")} ·{" "}
                    {new Date(record.at).toLocaleString()}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    <T>
                      Judge: <Var>{modelEvaluationSelectionLabel(record.evaluatorSelection)}</Var> ·{" "}
                      <Var>{record.rubricVersion}</Var>
                    </T>
                  </Text>
                  {record.verdict ? (
                    <>
                      {record.status === "scored" ? (
                        <Text className="text-sm text-foreground">
                          {modelEvaluationScoreSummary(record.verdict.scores, m)}
                        </Text>
                      ) : null}
                      <Text className="text-sm text-foreground">
                        {record.verdict.rationale.text}
                      </Text>
                    </>
                  ) : null}
                  {record.reason ? (
                    <Text className="text-sm text-foreground">{record.reason}</Text>
                  ) : null}
                </View>
              ))
            : null}
        </>
      ) : null}
    </View>
  );
}

function GuidanceCard({ guidance }: { guidance: ModelEvaluationGuidance }) {
  const gt = useGT();
  const messages = useMessages();
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="rounded-xl border border-border-subtle">
      <RowPressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="gap-1 p-3"
      >
        <Text className="text-sm font-t3-medium text-foreground">
          {modelEvaluationSelectionLabel(guidance.modelSelection)} · {guidance.taskCategory} ·{" "}
          {guidance.scope}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt`${{
            count: guidance.sampleCount,
          }} scored · ${{
            confidence: guidance.confidence,
          }}`}
        </Text>
      </RowPressable>
      {expanded ? (
        <View className="gap-3 px-3 pb-3">
          <Text className="text-xs text-foreground-muted">
            <T>
              Judge: <Var>{modelEvaluationSelectionLabel(guidance.evaluatorSelection)}</Var> ·{" "}
              <Var>{guidance.rubricVersion}</Var>
            </T>
          </Text>
          {modelEvaluationScoreRows(guidance, messages).map((score) => (
            <Text key={score.key} className="text-sm text-foreground">
              {gt`${{
                label: score.label,
              }}: ${{
                value: score.value,
              }} (${{
                count: score.count,
              }} scored)`}
            </Text>
          ))}
          <Text className="text-xs text-foreground-muted">
            {gt`${{
              count: guidance.insufficientEvidenceCount,
            }} observations lacked sufficient evidence.`}
          </Text>
          {guidance.sampleCount > 0 ? (
            <Text className="text-xs text-foreground-muted">
              {gt`Observed prompt lengths: ${{
                min: guidance.promptChars.min.toLocaleString(),
              }}–${{
                max: guidance.promptChars.max.toLocaleString(),
              }} characters (median ${{
                median: Math.round(guidance.promptChars.median).toLocaleString(),
              }}); this is not a context-window limit.`}
            </Text>
          ) : null}
          <ObservationList title={gt`Observed strengths`} items={guidance.strengths} />
          <ObservationList title={gt`Observed limitations`} items={guidance.weaknesses} />
          <ObservationList title={gt`Prompting guidance`} items={guidance.promptAdvice} />
        </View>
      ) : null}
    </View>
  );
}

function ObservationList({ title, items }: { title: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <View className="gap-1">
      <Text className="text-xs font-t3-medium text-foreground">{title}</Text>
      {items.map((item) => (
        <Text key={item} className="text-sm text-foreground">
          • {item}
        </Text>
      ))}
    </View>
  );
}
