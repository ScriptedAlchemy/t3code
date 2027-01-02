import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Alert } from "react-native";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

import type { WorktreeTexts } from "./useWorktreeTexts";

const { Children, mocks } = rs.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    worktree: { texts: null as WorktreeTexts | null },
    selects: new Map<string, (id: string) => void>(),
    updateSettings: rs.fn(),
    alert: rs.fn<typeof Alert.alert>(),
    targets: [] as ReturnType<typeof environment>[],
    readOnly: new Set<string>(),
    cannotOperate: false,
    projectSelected: false,
    projectEnvironmentIds: null as string[] | null,
  },
}));

// Plugin views around a section run in a web view; these cases cover the section itself.
rs.mock("./components/SettingsSectionViews", () => ({
  SettingsSectionViews: (props: { readonly children?: unknown }) => props.children,
  useSettingsSectionEnvironment: () => ({ environmentId: null, projectId: null, chooser: null }),
}));
rs.mock("react-native", () => ({
  View: Children,
  Alert: { alert: mocks.alert },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
rs.mock("@effect/atom-react", () => ({
  useAtomValue: () => AsyncResult.success({}),
  useAtomSet: () => () => {},
}));
rs.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
rs.mock("./ModelEvaluationSettings", () => ({ ModelEvaluationSettings: () => null }));
rs.mock("./PluginCatalogSettings", () => ({ PluginCatalogSettings: () => null }));
rs.mock("./StorageCleanup", () => ({ StorageCleanup: () => null }));
rs.mock("./SnoozePresets", () => ({ SnoozePresets: () => null }));
rs.mock("./components/DeviceSettingsSection", () => ({ DeviceSettingsSection: () => null }));
rs.mock("./PluginGenerationSettings", () => ({ PluginGenerationSettings: () => null }));
rs.mock("./SkillsLibrarySettings", () => ({ SkillsLibrarySettings: () => null }));
rs.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
rs.mock("./components/IssueTrackerList", () => ({ IssueTrackerList: () => null }));
rs.mock("./components/SourceControlAccounts", () => ({ ProjectAccountSection: () => null }));
rs.mock("./components/VersionControlSection", () => ({ VersionControlSection: () => null }));
rs.mock("./components/SourceControlProviderList", () => ({
  SourceControlProviderList: () => null,
}));
rs.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
rs.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
rs.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: (_targets: unknown, scope: string) =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId))
        .filter(() => !(mocks.cannotOperate && scope === AuthOrchestrationOperateScope)),
    ),
}));
rs.mock("../../state/server", () => ({
  serverEnvironment: { updateSettings: {}, settingsValueAtom: () => null },
}));
rs.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => null } }));
rs.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.targets }),
}));
rs.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.updateSettings,
}));
rs.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
rs.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
rs.mock("../../components/ui/AppText", () => ({ AppText: Children }));
rs.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
rs.mock("../../components/ui/Notice", () => ({ Notice: () => null }));
rs.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
rs.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
rs.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease.circle",
    items: [],
  }),
}));
rs.mock("./components/SourceControlWritingSections", () => ({
  SourceControlWritingSections: () => null,
}));
rs.mock("./components/SettingSwitch", () => ({ SettingSwitch: () => null }));
rs.mock("./InstructionsSheet", () => ({ InstructionsSheet: () => null }));
rs.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
rs.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ children, footer }: { children?: ReactNode; footer?: ReactNode }) => (
    <>
      {children}
      <p>{footer}</p>
    </>
  ),
}));
rs.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button role="radio" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
rs.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    subtitle,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    subtitle?: string;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <>
      <p>{subtitle}</p>
      <button
        role="switch"
        aria-checked={value ?? "mixed"}
        disabled={disabled}
        onClick={() => onValueChange(!value)}
      >
        {label}
      </button>
    </>
  ),
}));
rs.mock("../../components/ui/ScopedSwitchRow", () => ({
  ScopedSwitchRow: (props: { label: string; state: { disabled: boolean } }) => (
    <button role="switch" disabled={props.state.disabled}>
      {props.label}
    </button>
  ),
}));
rs.mock("./ModelSetting", () => ({ ModelSettingRow: () => null }));
rs.mock("./TextSetting", () => ({ TextSettingRow: () => null, TextSettingSheet: () => null }));
rs.mock("./WorktreeSettings", () => ({
  BRANCH_NAMING_CHOICES: [{ mode: "custom", label: "Custom", description: "" }],
  BranchNamesSection: (props: { children: ReactNode; texts: WorktreeTexts }) => {
    mocks.worktree.texts = props.texts;
    return props.children;
  },
  WorktreeCleanupSection: () => null,
  WorktreeLocationRow: () => null,
}));
rs.mock("./components/SettingsSelectRow", () => ({
  SettingsSelectRow: (props: { label: string; onSelect: (id: string) => void }) => {
    mocks.selects.set(props.label, props.onSelect);
    return null;
  },
}));
rs.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
rs.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: mocks.targets,
    projectGroups: [
      {
        key: "project",
        label: "Project",
        members: mocks.targets
          .filter(
            (target) =>
              mocks.projectEnvironmentIds === null ||
              mocks.projectEnvironmentIds.includes(target.environmentId),
          )
          .flatMap(({ environmentId }) =>
            ["project", "second-checkout"].map((id) => ({
              project: { environmentId, id, workspaceRoot: `/work/${id}` },
            })),
          ),
      },
    ],
    selectedProjectKey: mocks.projectSelected ? "project" : null,
  }),
}));

import {
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";
import { SettingsLabsRouteScreen } from "./ThreadSettingsSections";

function environment(environmentId: string, label: string) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      distributionThreadPolicyDefault: undefined as
        | ServerConfig["distributionThreadPolicyDefault"]
        | undefined,
      distributionThreadPolicyDefaultAvailable: undefined as boolean | undefined,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      environment: {
        capabilities: {
          projectSettingsOverrides: true,
          threadAutoSettlement: true,
        },
      },
    },
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.projectSelected = false;
  mocks.projectEnvironmentIds = null;
  mocks.readOnly = new Set();
  mocks.cannotOperate = false;
  mocks.alert.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("shows one alert at a time when two machines silently drop a Labs change", async () => {
    mocks.targets = [environment("local", "Local"), environment("remote", "Remote")];
    mocks.updateSettings.mockResolvedValue(AsyncResult.success(DEFAULT_SERVER_SETTINGS));
    act(() => root.render(<SettingsLabsRouteScreen />));

    const switches = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    await act(async () => {
      for (const { label, environmentId } of mocks.targets) {
        switches.find((button) => button.textContent === label)!.click();
        expect(mocks.updateSettings).toHaveBeenLastCalledWith({
          environmentId,
          input: { patch: { backgroundCompactionEnabled: true } },
        });
      }
    });

    for (const [index, { label }] of mocks.targets.entries()) {
      expect(mocks.alert).toHaveBeenCalledTimes(index + 1);
      const [, message, buttons] = mocks.alert.mock.lastCall!;
      expect(message).toContain(`${label}: This environment does not support`);
      await act(async () => buttons?.[0]?.onPress?.());
    }
  });

  it("sends text saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    await act(async () => mocks.selects.get("Naming")!("custom"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("Use issue IDs."));
    act(() => mocks.worktree.texts!.save());
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  it.each([false, true])(
    "resets the page's other overrides when the thread type is locked: %s",
    async (cannotOperate) => {
      const target = environment("local", "Local");
      const threadType = { defaultThreadPolicySelection: "distribution" as const };
      target.serverConfig.settings = {
        ...target.serverConfig.settings,
        projectSettingsOverrides: {
          [ProjectId.make("project")]: { ...threadType, defaultRuntimeMode: "auto" },
        },
      };
      mocks.targets = [target];
      mocks.projectSelected = true;
      mocks.cannotOperate = cannotOperate;
      act(() => root.render(<SettingsThreadsRouteScreen />));
      const reset = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Use defaults",
      )!;

      await act(async () => reset.click());

      const overrides =
        mocks.updateSettings.mock.lastCall?.[0].input.patch.projectSettingsOverrides;
      expect(overrides.project ?? {}).toEqual(cannotOperate ? threadType : {});
    },
  );

  it.each([false, true])(
    "locks only the thread type rows for a session that cannot run agents: %s",
    async (cannotOperate) => {
      const target = environment("local", "Local");
      target.serverConfig.distributionThreadPolicyDefault = {
        pluginId: "example/review",
        localId: "review",
        contractVersion: "1",
      };
      target.serverConfig.distributionThreadPolicyDefaultAvailable = false;
      mocks.targets = [target];
      mocks.cannotOperate = cannotOperate;
      act(() => root.render(<SettingsThreadsRouteScreen />));
      const row = (label: string) =>
        [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
          (button) => button.textContent === label,
        )!;

      expect(row("Built-in chat").disabled).toBe(cannotOperate);
      expect(row("Distribution default").disabled).toBe(cannotOperate);
      expect(container.textContent).toContain("The distribution default cannot run on Local.");
      const others = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
      expect(others.some((button) => !button.disabled)).toBe(true);

      await act(async () => row("Distribution default").click());
      expect(mocks.updateSettings.mock.calls.map(([write]) => write.input.patch)).toEqual(
        cannotOperate ? [] : [{ defaultThreadPolicySelection: "distribution" }],
      );
    },
  );

  // regression: #18381 branch naming text saves when you leave the screen
  it("saves everything typed in one patch when the screen closes", async () => {
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    act(() => mocks.worktree.texts!.field("branchNamePrefix").setText("feat/"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("New rules."));
    await act(async () => root.unmount());
    root = createRoot(container);

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { patch: { branchNamePrefix: "feat/", branchNameInstructions: "New rules." } },
    });
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });

  it("distinguishes approvals for the same tool in two checkouts on one environment", async () => {
    const remote = environment("remote", "Remote");
    const approval = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const second = { ...approval, projectId: ProjectId.make("second-checkout") };
    remote.serverConfig.settings.codexMcpToolApprovals = [approval, second];
    mocks.targets = [environment("local", "Local"), remote];
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="T3 Code tools, 2 always allowed"]',
    )!;
    expect(container.textContent).not.toContain("delegate_task");
    act(() => header.click());
    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke approval for delegate_task · /work/second-checkout · Codex · Remote"]',
    )!;
    await act(async () => revoke.click());

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [second] } },
    });
  });

  it("resets only visible approvals in one write per environment", async () => {
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    const delegate = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const schedule = { ...delegate, server: "t3-code", tool: "schedule_task" } as const;
    local.serverConfig.settings.codexMcpToolApprovals = [
      delegate,
      schedule,
      { ...delegate, projectId: ProjectId.make("another-project") },
    ];
    remote.serverConfig.settings.codexMcpToolApprovals = [schedule];
    mocks.targets = [local, remote];
    mocks.projectSelected = true;
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="T3 Code tools, 3 always allowed"]',
    )!;
    act(() => header.click());
    const reset = container.querySelector<HTMLButtonElement>('button[aria-label="Reset all"]')!;
    await act(async () => reset.click());
    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { revokeCodexMcpToolApprovals: [delegate, schedule] } },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [schedule] } },
    });
  });
});
