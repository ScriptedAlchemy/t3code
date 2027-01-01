import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { SettingsRow } from "./components/SettingsRow";
import {
  externalHistoryNeedsPlugin,
  externalHistoryPluginNotice,
} from "@t3tools/client-runtime/externalHistory";
import {
  threadPolicyDefaultChoice,
  threadPolicyDefaultRows,
} from "@t3tools/client-runtime/thread-policy-default";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { codexMcpToolApprovalKey } from "@t3tools/contracts/settings";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text } from "../../components/ui/AppText";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadEnvMode, WorktreeSubmodules } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  type AgentFeedbackMode,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
} from "@t3tools/contracts/settings";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  RUNTIME_MODE_CHOICES,
  withManagedRuntimeModeLimits,
} from "../threads/thread-settings-options";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { BranchNamingSettings } from "./components/BranchNamingSettings";
import { DatabaseStorageNotice } from "./components/DatabaseStorageNotice";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { SymbolView } from "../../components/ui/AppSymbol";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { IssueTrackerSection } from "./components/IssueTrackerSection";
import { SourceControlProvidersSection } from "./components/SourceControlProvidersSection";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { useSettingsWriter } from "./useSettingsWriter";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { ModelEvaluationSettings } from "./ModelEvaluationSettings";
import { PluginCatalogSettings } from "./PluginCatalogSettings";
import { PluginGenerationSettings } from "./PluginGenerationSettings";
import { SkillsLibrarySettings } from "./SkillsLibrarySettings";
import { AutoSettleSettingsRows } from "./ThreadSettingsSections";
import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
  supportsSharedSettingsSync,
} from "@t3tools/client-runtime/state/shared-settings";
import { useHomeListOptions } from "../home/home-list-options";
import { useEnvironments } from "../../state/environments";
import {
  SettingsSectionViews,
  useSettingsSectionEnvironment,
} from "./components/SettingsSectionViews";
import { SnoozePresets } from "./SnoozePresets";
import { DeviceSettingsSection } from "./components/DeviceSettingsSection";
import { StorageCleanup } from "./StorageCleanup";

type SettingsPage = "threads" | "source-control" | "worktrees" | "maintenance" | "plugins";

const PAGE_TITLES: Record<SettingsPage, string | Msg> = {
  threads: msg({ context: "settings page title" })`Threads`,
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
  plugins: msg("Plugins"),
};

const PAGE_PROJECT_KEYS: Record<SettingsPage, readonly ProjectScopedServerSettingKey[]> = {
  threads: [
    "defaultThreadEnvMode",
    "defaultRuntimeMode",
    "defaultThreadPolicySelection",
    "responseStreamingMode",
    "enableAgentBrowserAccess",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
  ],
  "source-control": ["defaultAutoPull", "removeAgentCreditsOnMerge"],
  worktrees: [
    "newWorktreesStartFromOrigin",
    "worktreeSubmodules",
    "branchNamingMode",
    "branchNamePrefix",
    "branchNameInstructions",
  ],
  maintenance: ["continueThreadsAfterServerUpdate"],
  plugins: ["contextRestartAboveTokens"],
};

const SUBMODULE_CHOICES: ReadonlyArray<{
  readonly mode: WorktreeSubmodules | null;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or initialize recursively."),
  },
  {
    mode: "recursive",
    label: msg({ context: "initialize submodules recursively" })`Recursive`,
    description: msg("Initialize nested submodules too."),
  },
  {
    mode: "top-level",
    label: msg("Top level only"),
    description: msg("Skip submodules declared inside other submodules."),
  },
  {
    mode: "none",
    label: msg({ context: "do not initialize submodules" })`Skip`,
    description: msg("Leave submodules empty for a setup script."),
  },
];

const WORKSPACE_CHOICES: ReadonlyArray<{
  readonly mode: ThreadEnvMode | null;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or the current checkout."),
  },
  {
    mode: "local",
    label: msg("Current checkout"),
    description: msg("Start new threads in the existing workspace."),
  },
  {
    mode: "worktree",
    label: msg("New worktree"),
    description: msg("Give each new thread a separate checkout."),
  },
];

const STREAMING_CHOICES: ReadonlyArray<{
  readonly mode: ResponseStreamingMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "turn",
    label: msg("After the turn"),
    description: msg("Show the answer when the agent finishes."),
  },
  {
    mode: "paragraph",
    label: msg("Finished paragraphs"),
    description: msg("Show each paragraph or code block as it completes."),
  },
];

const CONTEXT_RESTART_CHOICES: ReadonlyArray<number | null> = [
  null,
  150_000,
  200_000,
  300_000,
  500_000,
];

// Only servers with thread auto-settlement store these, so other targets get the rest of a patch.
const AUTO_SETTLE_SETTING_KEYS: ReadonlySet<string> = new Set([
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
]);

function planServerSettingsWrites(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
  patch: ServerSettingsPatch,
) {
  const capable = targets.filter((target) => supportsSharedSettingsSync(target.environment));
  const others = targets.filter((target) => !supportsSharedSettingsSync(target.environment));
  const othersPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => !AUTO_SETTLE_SETTING_KEYS.has(key)),
  ) as ServerSettingsPatch;
  return [
    ...planMobileScopedSettingsPatch(capable, projectSelected, patch),
    ...(Object.keys(othersPatch).length > 0
      ? planMobileScopedSettingsPatch(others, projectSelected, othersPatch)
      : []),
  ];
}

export function SettingsThreadsRouteScreen() {
  return <ServerSettingsDetail page="threads" />;
}

export function SettingsEnvironmentSourceControlRouteScreen() {
  return <ServerSettingsDetail page="source-control" />;
}

export function SettingsWorktreesRouteScreen() {
  return <ServerSettingsDetail page="worktrees" />;
}

export function SettingsEnvironmentMaintenanceRouteScreen() {
  return <ServerSettingsDetail page="maintenance" />;
}

export function SettingsPluginsRouteScreen() {
  return <ServerSettingsDetail page="plugins" />;
}

function ServerSettingsDetail(props: { readonly page: SettingsPage }) {
  const { environments } = useEnvironments();
  const { options, setHideOfflineEnvironments } = useHomeListOptions(
    new Set(environments.map((environment) => environment.environmentId)),
  );
  const gt = useGT();
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { selectedTargets, scopeConfigPending, projectGroups, selectedProjectKey } =
    useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const operable = useEnvironmentsWithScope(selectedTargets, AuthOrchestrationOperateScope);
  const projectSelected = selectedProjectKey !== null;
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (selectedProject?.members.map((member) => member.project) ?? []) : null,
  );
  // Plugin views bind to one environment or project, as web's settings sections do; with several
  // selected, the user chooses whose views show.
  const sectionChoice = useSettingsSectionEnvironment(
    targets.map((target) => ({
      environmentId: target.environment.environmentId,
      label: target.environment.label,
      projectId: target.projectId,
    })),
    // Storage cleanup and snooze are drawn natively, so every selected environment is one to choose.
    { drawsNatively: props.page === "maintenance" || props.page === "threads" },
  );
  const sectionScope = {
    environmentId: sectionChoice.environmentId,
    projectId: sectionChoice.projectId,
  };
  const [pendingWrites, setPendingWrites] = useState(0);
  const writeInFlight = useRef(false);
  // Closing views can save after controls disable; queue those patches behind the pending write.
  const queuedPatch = useRef<{ key: string; patch: ServerSettingsPatch } | null>(null);
  const targetsKey = targets
    .map((target) => `${target.environment.environmentId}:${target.projectId}`)
    .join(",");
  const [pendingTargets, setPendingTargets] = useState<
    readonly ScopedMobileSettingsTarget[] | null
  >(null);
  const canWriteSettings =
    targets.length > 0 &&
    targets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const canChangeThreadType = targets.every((target) =>
    operable.has(target.environment.environmentId),
  );
  // The server refuses a whole reset that would also change a thread type this session may not.
  const resettableKeys = PAGE_PROJECT_KEYS[props.page].filter(
    (key) => key !== "defaultThreadPolicySelection" || canChangeThreadType,
  );
  const displayTargets = pendingWrites > 0 && pendingTargets !== null ? pendingTargets : targets;
  const hasConnectedSelection = targets.length > 0;
  const reference = displayTargets[0] ?? null;
  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(displayTargets, key);
  // `uniform` folds a real null into "mixed"; nullable keys need the distinction.
  const isMixed = (key: keyof ServerSettings) =>
    reference === null ||
    displayTargets.some((entry) => entry.settings[key] !== reference.settings[key]);
  const writeSettings = useSettingsWriter();
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const rememberedApprovals =
    props.page === "threads" ? projectToolApprovals(targets, projectGroups) : [];
  const write = (patch: ServerSettingsPatch) => {
    if (writeInFlight.current) {
      const queued = queuedPatch.current;
      queuedPatch.current = {
        key: targetsKey,
        patch: queued?.key === targetsKey ? { ...queued.patch, ...patch } : patch,
      };
      return;
    }
    if (
      !hasConnectedSelection ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const writes = planServerSettingsWrites(targets, projectSelected, patch);
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
      const queued = queuedPatch.current;
      queuedPatch.current = null;
      // These targets may not show this write yet, so send it again with the
      // queued patch; project overrides are replaced whole.
      if (queued?.key === targetsKey) write({ ...patch, ...queued.patch });
    });
  };
  const clearProjectOverrides = () => {
    if (
      writeInFlight.current ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const writes = planMobileScopedSettingsClear(targets, resettableKeys);
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      // Resending a draft over these pre-clear targets would undo the clear.
      queuedPatch.current = null;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
    });
  };
  const disabled = !canWriteSettings || pendingWrites > 0 || !hasConnectedSelection;
  const managed = (...keys: string[]) => managedSettingReason(targets, keys, m);
  // A locked row keeps its explanation and says who manages it.
  const managedSubtitle = (key: string, subtitle: string) => {
    const reason = managed(key);
    return reason === undefined ? subtitle : gt`${{ subtitle }} ${{ reason }}`;
  };
  const runtimeModeChoices = withManagedRuntimeModeLimits(
    RUNTIME_MODE_CHOICES,
    targets.map((target) => target.environment.serverConfig.managedPolicy),
    m,
  );
  const threadType = threadPolicyDefaultChoice(
    displayTargets.map(({ environment, settings, sources }) => ({
      label: environment.label,
      overridden: sources.defaultThreadPolicySelection === "project",
      serverConfig: environment.serverConfig,
      selection: settings.defaultThreadPolicySelection,
    })),
    m,
  );
  const disabledFor = (key: string) =>
    disabled ||
    managed(key) !== undefined ||
    (projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(
        key as (typeof PROJECT_SCOPED_SERVER_SETTING_KEYS)[number],
      ));

  return (
    <SettingsScreen title={m(PAGE_TITLES[props.page])} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {sectionChoice.chooser}
        {props.page === "plugins" ? <PluginCatalogSettings targets={selectedTargets} /> : null}
        {props.page === "plugins" ? (
          <SettingsSection title={gt`Thread list`}>
            <SettingsSwitchRow
              icon="wifi.slash"
              label={gt`Hide offline environments`}
              subtitle={gt`Hide threads from offline environments on this device.`}
              value={options.hideOfflineEnvironments}
              onValueChange={setHideOfflineEnvironments}
            />
          </SettingsSection>
        ) : null}
        {!hasConnectedSelection || reference === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            {scopeConfigPending
              ? gt`Loading…`
              : projectSelected
                ? gt`Select a project with a checkout on a connected environment.`
                : gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          <>
            <ManagedPolicyNotice targets={targets} />
            {projectSelected ? (
              <SettingsProjectOverridesSection
                projectLabel={selectedProject?.label ?? gt`Unavailable project`}
                hasOverrides={targets.some((target) =>
                  resettableKeys.some((key) => target.sources[key] === "project"),
                )}
                pending={pendingWrites > 0}
                disabled={!canWriteSettings}
                onClear={clearProjectOverrides}
              />
            ) : null}
            {props.page === "threads" ? (
              <>
                <SettingsSection
                  title={gt`Default workspace`}
                  footer={managed("defaultThreadEnvMode")}
                  trailing={
                    pendingWrites === 0 && isMixed("defaultThreadEnvMode") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {WORKSPACE_CHOICES.filter(
                    (choice) => choice.mode !== null || !projectSelected,
                  ).map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode ?? "inherit"}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={
                        !isMixed("defaultThreadEnvMode") &&
                        uniform("defaultThreadEnvMode") === choice.mode
                      }
                      separated={index > 0}
                      disabled={disabledFor("defaultThreadEnvMode")}
                      onPress={() => write({ defaultThreadEnvMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection
                  title={gt`Default permissions`}
                  footer={managed("defaultRuntimeMode")}
                  trailing={
                    pendingWrites === 0 && uniform("defaultRuntimeMode") === null ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {runtimeModeChoices.map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode}
                      label={m(choice.label)}
                      description={choice.disabledReason ?? m(choice.description)}
                      selected={uniform("defaultRuntimeMode") === choice.mode}
                      separated={index > 0}
                      disabled={
                        disabledFor("defaultRuntimeMode") || choice.disabledReason !== undefined
                      }
                      onPress={() => write({ defaultRuntimeMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                {threadType === null ? null : (
                  <SettingsSection
                    title={gt`Default thread type`}
                    footer={[managed("defaultThreadPolicySelection"), threadType.notice]
                      .filter(Boolean)
                      .join(" ")}
                    trailing={
                      pendingWrites === 0 && threadType.mixed ? (
                        <MixedValuesLabel projectSelected={projectSelected} />
                      ) : null
                    }
                  >
                    {threadPolicyDefaultRows(threadType, {
                      canOperate: canChangeThreadType,
                      disabled: disabledFor("defaultThreadPolicySelection"),
                    }).map(({ id, value, ...row }, index) => (
                      <SettingsChoiceRow
                        key={id}
                        {...row}
                        separated={index > 0}
                        onPress={() => {
                          if (value !== undefined) write({ defaultThreadPolicySelection: value });
                        }}
                      />
                    ))}
                  </SettingsSection>
                )}
                <SettingsSection
                  title={gt`Response streaming`}
                  footer={managed("responseStreamingMode")}
                  trailing={
                    pendingWrites === 0 && uniform("responseStreamingMode") === null ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {STREAMING_CHOICES.map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={uniform("responseStreamingMode") === choice.mode}
                      separated={index > 0}
                      disabled={disabledFor("responseStreamingMode")}
                      onPress={() => write({ responseStreamingMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                {projectSelected ? null : (
                  <SettingsSection>
                    <SettingsSwitchRow
                      icon="text.bubble"
                      label={gt`Suggest next prompt`}
                      subtitle={managedSubtitle(
                        "promptSuggestionsEnabled",
                        gt`Show a predicted next message in the empty composer after a turn, for providers that support it. Tab uses it on web and desktop, Space on mobile. Each is an extra cached request on your plan. Open threads may need a restart to pick up a change.`,
                      )}
                      value={uniform("promptSuggestionsEnabled")}
                      disabled={disabledFor("promptSuggestionsEnabled")}
                      onValueChange={(value) => write({ promptSuggestionsEnabled: value })}
                    />
                  </SettingsSection>
                )}
                <SettingsSectionViews sectionId="browser-agent-access" {...sectionScope}>
                  <SettingsSection title={gt`Preview browser`}>
                    <SettingsSwitchRow
                      icon="globe"
                      label={gt`Agent browser access`}
                      subtitle={managedSubtitle(
                        "enableAgentBrowserAccess",
                        gt`Allow agents to use the in-app preview browser.`,
                      )}
                      value={uniform("enableAgentBrowserAccess")}
                      disabled={disabledFor("enableAgentBrowserAccess")}
                      onValueChange={(value) => write({ enableAgentBrowserAccess: value })}
                    />
                  </SettingsSection>
                </SettingsSectionViews>
                <SettingsSectionViews sectionId="devices" {...sectionScope}>
                  <DeviceSettingsSection
                    environmentId={sectionScope.environmentId}
                    targets={[
                      ...new Map(
                        targets.map(({ environment }) => [
                          environment.environmentId,
                          {
                            environmentId: environment.environmentId,
                            label: environment.label,
                            connected: true,
                            canWrite: writableEnvironments.has(environment.environmentId),
                            hubEnabled: environment.serverConfig.settings.enableDeviceSupport,
                          },
                        ]),
                      ).values(),
                    ]}
                    projectScope={projectSelected}
                    hubEnabled={uniform("enableDeviceSupport")}
                    agentAccessEnabled={uniform("enableAgentDeviceAccess")}
                    managed={{
                      hub: managed("enableDeviceSupport") !== undefined,
                      agent: managed("enableAgentDeviceAccess") !== undefined,
                    }}
                    writeProjectAgentAccess={(enabled) =>
                      write({ enableAgentDeviceAccess: enabled })
                    }
                  />
                </SettingsSectionViews>
                <SnoozePresets environmentId={sectionChoice.environmentId} />
                <AutoSettleSettingsRows write={write} pending={pendingWrites > 0} />
                {rememberedApprovals.length > 0 ? (
                  <SettingsSectionViews sectionId="remembered-tool-approvals" {...sectionScope}>
                    <SettingsSection>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ expanded: approvalsOpen }}
                        accessibilityLabel={[
                          m(T3_TOOLS_TITLE),
                          m(alwaysAllowedCount(rememberedApprovals.length)),
                        ].join(", ")}
                        className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-60"
                        onPress={() => setApprovalsOpen(!approvalsOpen)}
                      >
                        <SymbolView
                          name="wrench.and.screwdriver"
                          size={22}
                          tintColorClassName="accent-icon"
                        />
                        <Text textRole="body" className="flex-1 text-foreground">
                          {m(T3_TOOLS_TITLE)}
                        </Text>
                        <Text
                          textRole="footnote"
                          className="max-w-[40%] text-right text-foreground-muted"
                        >
                          {m(alwaysAllowedCount(rememberedApprovals.length))}
                        </Text>
                        <SymbolView
                          name={approvalsOpen ? "chevron.down" : "chevron.right"}
                          size={16}
                          tintColorClassName="accent-chevron"
                        />
                      </Pressable>
                      {approvalsOpen ? (
                        <>
                          {rememberedApprovals.map((entry) => {
                            const { approval, environmentId, detail } = entry;
                            const disabled = !writableEnvironments.has(environmentId);
                            return (
                              <View
                                key={JSON.stringify([
                                  environmentId,
                                  codexMcpToolApprovalKey(approval),
                                ])}
                                className="min-h-16 flex-row items-center gap-2 border-t border-border-subtle ps-4 pe-1"
                              >
                                <View className="min-w-0 flex-1 gap-1 py-3">
                                  <Text textRole="body" className="text-foreground">
                                    {approval.tool}
                                  </Text>
                                  <Text textRole="footnote" className="text-foreground-muted">
                                    {detail}
                                  </Text>
                                </View>
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={`${gt`Revoke approval for ${{ tool: approval.tool }}`} · ${detail}`}
                                  className="min-h-[48px] justify-center px-3 active:opacity-60 disabled:opacity-45"
                                  disabled={disabled}
                                  onPress={() =>
                                    void writeSettings(targets, revokeToolApprovalWrites([entry]))
                                  }
                                >
                                  <Text className="text-sm font-t3-medium text-primary-text">{gt`Revoke`}</Text>
                                </Pressable>
                              </View>
                            );
                          })}
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={gt`Reset all`}
                            className="min-h-[48px] items-center justify-center border-t border-border-subtle px-4 active:opacity-60 disabled:opacity-45"
                            disabled={
                              !rememberedApprovals.every(({ environmentId }) =>
                                writableEnvironments.has(environmentId),
                              )
                            }
                            onPress={() =>
                              void writeSettings(
                                targets,
                                revokeToolApprovalWrites(rememberedApprovals),
                              )
                            }
                          >
                            <Text
                              textRole="body"
                              className="text-danger-foreground"
                            >{gt`Reset all`}</Text>
                          </Pressable>
                        </>
                      ) : null}
                    </SettingsSection>
                  </SettingsSectionViews>
                ) : null}
              </>
            ) : null}

            {props.page === "plugins" ? (
              <>
                <SettingsSection
                  title={gt`LCM: restart large threads`}
                  footer={gt`When a Codex thread's context reaches the limit, continue in a fresh conversation built from summaries and the newest messages. Needs a plugin that supplies summaries.`}
                  trailing={
                    pendingWrites === 0 && isMixed("contextRestartAboveTokens") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {[
                    ...CONTEXT_RESTART_CHOICES,
                    ...(reference === null ||
                    CONTEXT_RESTART_CHOICES.includes(reference.settings.contextRestartAboveTokens)
                      ? []
                      : [reference.settings.contextRestartAboveTokens]),
                  ].map((tokens, index) => (
                    <SettingsChoiceRow
                      key={tokens ?? "off"}
                      label={
                        tokens === null
                          ? gt`Off`
                          : gt`Above ${{
                              count: formatTokens(tokens),
                            }} tokens`
                      }
                      selected={
                        !isMixed("contextRestartAboveTokens") &&
                        reference?.settings.contextRestartAboveTokens === tokens
                      }
                      separated={index > 0}
                      disabled={disabledFor("contextRestartAboveTokens")}
                      onPress={() => write({ contextRestartAboveTokens: tokens })}
                    />
                  ))}
                </SettingsSection>
                {!projectSelected &&
                selectedTargets.some(
                  (target) =>
                    target.serverConfig.environment.capabilities.externalHistory === 1 ||
                    externalHistoryNeedsPlugin(target.serverConfig),
                ) ? (
                  <SettingsSection title={gt`LCM: external history`}>
                    {selectedTargets
                      .filter((target) => externalHistoryNeedsPlugin(target.serverConfig))
                      .map((target) => (
                        <ListRowLayout
                          key={target.environmentId}
                          icon="exclamationmark.triangle"
                          label={target.label}
                          description={m(externalHistoryPluginNotice)}
                        />
                      ))}
                    {selectedTargets
                      .filter(
                        (target) =>
                          target.serverConfig.environment.capabilities.externalHistory === 1,
                      )
                      .map((target) => (
                        <SettingsRow
                          key={target.environmentId}
                          icon="magnifyingglass"
                          label={target.label}
                          value={m(msg("Allow external history search"))}
                          onPress={() =>
                            navigation.navigate("SettingsExternalHistory", {
                              environmentId: target.environmentId,
                            })
                          }
                        />
                      ))}
                  </SettingsSection>
                ) : null}
                {selectedTargets
                  .filter(
                    (target) => target.serverConfig.environment.capabilities.skillsLibrary === true,
                  )
                  .map((target) => (
                    <SettingsSection key={target.environmentId} title={target.label}>
                      <SkillsLibrarySettings environment={target} />
                    </SettingsSection>
                  ))}
                <PluginGenerationSettings
                  targets={displayTargets}
                  projectSelected={projectSelected}
                  disabled={disabledFor("pluginGeneration")}
                  pauseDisabled={disabledFor("pausePluginGeneration")}
                  write={write}
                />
                <ModelEvaluationSettings />
              </>
            ) : null}

            {props.page === "source-control" ? (
              <>
                {projectSelected ? null : (
                  <SettingsSectionViews sectionId="source-control" {...sectionScope}>
                    <SourceControlProvidersSection
                      environments={selectedTargets}
                      canWrite={(environmentId) => writableEnvironments.has(environmentId)}
                    />
                  </SettingsSectionViews>
                )}
                {projectSelected ? null : (
                  <SettingsSectionViews sectionId="issue-trackers" {...sectionScope}>
                    <IssueTrackerSection environments={selectedTargets} />
                  </SettingsSectionViews>
                )}
                <SettingsSection title={gt`Pull requests`}>
                  <SettingsSwitchRow
                    icon={PullRequestGlyph.merged}
                    label={gt`Remove agent credits when merging`}
                    subtitle={managedSubtitle(
                      "removeAgentCreditsOnMerge",
                      gt`Remove recognized agent credits from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.`,
                    )}
                    value={uniform("removeAgentCreditsOnMerge")}
                    disabled={disabledFor("removeAgentCreditsOnMerge")}
                    onValueChange={(value) => write({ removeAgentCreditsOnMerge: value })}
                  />
                </SettingsSection>
                <SettingsSection title={gt`Default branch`}>
                  <SettingsSwitchRow
                    icon="arrow.down.circle"
                    label={gt`Automatically pull`}
                    subtitle={managedSubtitle(
                      "defaultAutoPull",
                      gt`Keep the default branch current when there are no local changes.`,
                    )}
                    value={uniform("defaultAutoPull")}
                    disabled={disabledFor("defaultAutoPull")}
                    onValueChange={(value) => write({ defaultAutoPull: value })}
                  />
                </SettingsSection>
                <SettingsSection title={gt`Clones`}>
                  <SettingsSwitchRow
                    icon="folder"
                    label={gt`Clone into host folders`}
                    subtitle={gt`Clones go to ${{ path: "github.com/owner/repo" }} under the Add project folder, like ${{ tool: "ghq" }}.`}
                    value={uniform("ghqCloneLayout")}
                    disabled={disabledFor("ghqCloneLayout")}
                    onValueChange={(value) => write({ ghqCloneLayout: value })}
                  />
                </SettingsSection>
              </>
            ) : null}

            {props.page === "worktrees" ? (
              <>
                <SettingsSectionViews sectionId="worktree-creation" {...sectionScope}>
                  <SettingsSection title={gt`New worktrees`}>
                    <SettingsSwitchRow
                      icon="arrow.triangle.branch"
                      label={gt`Start from remote`}
                      subtitle={managedSubtitle(
                        "newWorktreesStartFromOrigin",
                        gt`Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.`,
                      )}
                      value={uniform("newWorktreesStartFromOrigin")}
                      disabled={disabledFor("newWorktreesStartFromOrigin")}
                      onValueChange={(value) => write({ newWorktreesStartFromOrigin: value })}
                    />
                  </SettingsSection>
                  <SettingsSection
                    title={gt`Worktree submodules`}
                    footer={managed("worktreeSubmodules")}
                    trailing={
                      pendingWrites === 0 && isMixed("worktreeSubmodules") ? (
                        <MixedValuesLabel projectSelected={projectSelected} />
                      ) : null
                    }
                  >
                    {SUBMODULE_CHOICES.filter(
                      (choice) => choice.mode !== null || !projectSelected,
                    ).map((choice, index) => (
                      <SettingsChoiceRow
                        key={choice.mode ?? "inherit"}
                        label={m(choice.label)}
                        description={m(choice.description)}
                        selected={
                          !isMixed("worktreeSubmodules") &&
                          uniform("worktreeSubmodules") === choice.mode
                        }
                        separated={index > 0}
                        disabled={disabledFor("worktreeSubmodules")}
                        onPress={() => write({ worktreeSubmodules: choice.mode })}
                      />
                    ))}
                  </SettingsSection>
                </SettingsSectionViews>
                <SettingsSectionViews sectionId="worktree-branches" {...sectionScope}>
                  <BranchNamingSettings
                    key={targetsKey}
                    mode={uniform("branchNamingMode")}
                    prefix={uniform("branchNamePrefix")}
                    instructions={uniform("branchNameInstructions")}
                    disabled={{
                      mode: disabledFor("branchNamingMode"),
                      prefix: disabledFor("branchNamePrefix"),
                      instructions: disabledFor("branchNameInstructions"),
                    }}
                    onChange={write}
                  />
                </SettingsSectionViews>
              </>
            ) : null}

            {props.page === "maintenance" ? (
              <>
                {!projectSelected ? (
                  <>
                    <SettingsSectionViews sectionId="storage-database" {...sectionScope}>
                      <DatabaseStorageNotice
                        targets={selectedTargets.filter(
                          (target) =>
                            target.serverConfig.environment.capabilities.databaseStorage === true,
                        )}
                      />
                    </SettingsSectionViews>
                    <StorageCleanup
                      environmentId={sectionChoice.environmentId}
                      label={
                        targets.find(
                          (target) =>
                            target.environment.environmentId === sectionChoice.environmentId,
                        )?.environment.label ?? ""
                      }
                    />
                  </>
                ) : null}
                {!projectSelected ? (
                  <SettingsSection title={gt`Manage environments`}>
                    {selectedTargets.map((target) => (
                      <SettingsRow
                        key={target.environmentId}
                        icon={
                          ENVIRONMENT_MACHINE_SYMBOLS[
                            resolveEnvironmentMachineKind(target.serverConfig)
                          ]
                        }
                        label={target.label}
                        value={gt`Server and provider updates`}
                        onPress={() =>
                          navigation.navigate("SettingsEnvironmentDetail", {
                            environmentId: target.environmentId,
                          })
                        }
                      />
                    ))}
                  </SettingsSection>
                ) : null}
                <SettingsSection title={gt`Updates`}>
                  <SettingsSwitchRow
                    icon="arrow.clockwise"
                    label={gt`Check provider updates`}
                    subtitle={managedSubtitle(
                      "enableProviderUpdateChecks",
                      projectSelected
                        ? gt`Environment-wide setting. Select All projects to change it.`
                        : gt`Check installed provider CLIs for newer versions and fetch model catalog updates. When off, new models may not appear.`,
                    )}
                    value={uniform("enableProviderUpdateChecks")}
                    disabled={disabledFor("enableProviderUpdateChecks")}
                    onValueChange={(value) => write({ enableProviderUpdateChecks: value })}
                  />
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="arrow.uturn.forward"
                      label={gt`Continue after restart`}
                      subtitle={managedSubtitle(
                        "continueThreadsAfterServerUpdate",
                        gt`Resume interrupted threads after an update or restart.`,
                      )}
                      value={uniform("continueThreadsAfterServerUpdate")}
                      disabled={disabledFor("continueThreadsAfterServerUpdate")}
                      onValueChange={(value) => write({ continueThreadsAfterServerUpdate: value })}
                    />
                  </View>
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="bolt.circle"
                      label={gt`Keep awake while agents work`}
                      subtitle={managedSubtitle(
                        "keepAwakeWhileAgentsWork",
                        projectSelected
                          ? gt`Environment-wide setting. Select All projects to change it.`
                          : gt`Stop the computer from sleeping while agents work. Closing a laptop lid still sleeps it.`,
                      )}
                      value={uniform("keepAwakeWhileAgentsWork")}
                      disabled={disabledFor("keepAwakeWhileAgentsWork")}
                      onValueChange={(value) => write({ keepAwakeWhileAgentsWork: value })}
                    />
                  </View>
                </SettingsSection>
                {!projectSelected ? (
                  <AgentFeedbackSection targets={selectedTargets} writable={writableEnvironments} />
                ) : null}
              </>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

const AGENT_FEEDBACK_CHOICES: ReadonlyArray<{
  readonly mode: AgentFeedbackMode;
  readonly label: string;
  readonly description: string;
}> = [
  { mode: "off", label: msg("Off"), description: msg("Agents send no feedback to the T3 team.") },
  {
    mode: "on-request",
    label: msg("When I ask"),
    description: msg("When you ask, you see a short report and send it if you approve."),
  },
  {
    mode: "auto",
    label: msg("Automatic"),
    description: msg("Agents also report T3 Code problems they hit on their own."),
  },
];

/** One choice list per connected machine that offers it, since each machine's own setting decides. */
function AgentFeedbackSection({
  targets,
  writable,
}: {
  readonly targets: readonly SettingsTarget[];
  readonly writable: ReadonlySet<EnvironmentId>;
}) {
  const gt = useGT();
  const m = useMessages();
  const supported = targets.filter(
    (environment) => environment.serverConfig.environment.capabilities.agentFeedback === true,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "agentFeedback update",
    reportFailure: true,
  });
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      {supported.map((environment) => {
        const policy = environment.serverConfig.managedPolicy;
        const managed = isManagedSettingPath(policy, "agentFeedback");
        const mode = environment.serverConfig.settings.agentFeedback.mode;
        return (
          <SettingsSection
            key={environment.environmentId}
            title={
              targets.length === 1
                ? gt`Agent feedback`
                : gt`Agent feedback · ${{ label: environment.label }}`
            }
            {...(managed
              ? { footer: gt`Managed by ${{ organization: policy?.organization }}.` }
              : {})}
          >
            {AGENT_FEEDBACK_CHOICES.map((choice, index) => (
              <SettingsChoiceRow
                key={choice.mode}
                label={m(choice.label)}
                description={m(choice.description)}
                selected={mode === choice.mode}
                separated={index > 0}
                disabled={managed || !writable.has(environment.environmentId)}
                onPress={() =>
                  void updateSettings({
                    environmentId: environment.environmentId,
                    input: { patch: { agentFeedback: { mode: choice.mode } } },
                  })
                }
              />
            ))}
          </SettingsSection>
        );
      })}
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Reports go to the T3 team. A report you ask for is shown to you first in a card, with an
          outline of recent turns. Turn on Include the conversation there to add the messages of the
          turns the report is about.
        </T>
      </Text>
    </View>
  );
}

function MixedValuesLabel(props: { readonly projectSelected: boolean }) {
  const gt = useGT();
  return (
    <Text
      accessibilityLabel={
        props.projectSelected
          ? gt`Selected project checkouts use different values`
          : gt`Selected environments use different values`
      }
      className="px-2 text-sm text-foreground-muted android:px-4"
    >
      <T>Mixed</T>
    </Text>
  );
}

/** Locked settings are refused when saved; say so before the user tries. */
function ManagedPolicyNotice(props: { readonly targets: readonly ScopedMobileSettingsTarget[] }) {
  const organizations = [
    ...new Set(
      props.targets.flatMap((target) => {
        const policy = target.environment.serverConfig.managedPolicy;
        return policy !== undefined && policy.lockedSettings.length > 0
          ? [policy.organization]
          : [];
      }),
    ),
  ];
  if (organizations.length === 0) return null;
  return (
    <Text className="px-2 text-sm text-foreground-muted android:px-4">
      <T>
        Some settings are managed by <Var>{organizations.join(", ")}</Var> and cannot be changed
        here.
      </T>
    </Text>
  );
}
