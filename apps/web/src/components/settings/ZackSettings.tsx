import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  MAX_CONTEXT_RESTART_ABOVE_TOKENS,
  MIN_CONTEXT_RESTART_ABOVE_TOKENS,
} from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { ExternalHistoryButton } from "../externalHistory/ExternalHistoryDialog";
import { Input } from "../ui/input";
import { ModelEvaluationSettings } from "./ModelEvaluationSettings";
import { PluginGenerationSettings } from "./PluginGenerationSettings";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { SkillsLibraryRows } from "./SkillsLibrarySettings";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** Fork-only feature preferences, grouped so they are easy to find. */
export function ZackSettings() {
  const { connectedEnvironments } = useSettingsScope();
  const gt = useGT();
  return (
    <SettingsSection id="zack" title={gt`Zack`} variant="plain">
      <div className="space-y-6">
        <SettingsSection title={gt`LCM (lossless context management)`}>
          <ContextRestartRow />
          <ExternalHistoryRow />
        </SettingsSection>
        <SettingsSection title={gt`Skills`}>
          <PstackRow />
          <SkillsLibraryRows />
        </SettingsSection>
        <SettingsSection title={gt`Agent tools`}>
          <AgentGitHubReadGateRow />
        </SettingsSection>
        <PluginGenerationSettings />
        {connectedEnvironments.some(
          (target) => target.serverConfig?.environment.capabilities.modelEvaluations,
        ) ? (
          <ModelEvaluationSettings />
        ) : null}
      </div>
    </SettingsSection>
  );
}

function useIsProjectScope() {
  const { scope } = useSettingsScope();
  return scope.kind === "project" || scope.kind === "checkout";
}

function ContextRestartRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["contextRestartAboveTokens"]);
  const current = settings.contextRestartAboveTokens;
  return (
    <SettingsRow
      serverScoped
      settingKeys={["contextRestartAboveTokens"]}
      mixed={mixed}
      {...setting("context-restart")}
      description={gt`When a Codex thread's context reaches this many tokens, continue in a fresh conversation built from summaries and the newest messages. Needs a plugin that supplies summaries. Empty is off.`}
      resetAction={
        current !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset restart from summaries to default`}
            tooltip={gt`Reset restart from summaries to off`}
            onClick={() => updateSettings({ contextRestartAboveTokens: null })}
          />
        ) : null
      }
      control={
        <Input
          key={mixed ? "mixed" : String(current)}
          type="number"
          inputMode="numeric"
          min={MIN_CONTEXT_RESTART_ABOVE_TOKENS}
          max={MAX_CONTEXT_RESTART_ABOVE_TOKENS}
          step={10_000}
          defaultValue={mixed || current === null ? "" : current}
          placeholder={mixed ? gt`Mixed` : gt`Off`}
          aria-label={gt`Restart above tokens`}
          onBlur={(event) => {
            const typed = event.target.value.trim();
            if (mixed && typed === "") return;
            const next =
              typed === ""
                ? null
                : Math.min(
                    MAX_CONTEXT_RESTART_ABOVE_TOKENS,
                    Math.max(MIN_CONTEXT_RESTART_ABOVE_TOKENS, Math.round(Number(typed))),
                  );
            if (next !== null && !Number.isFinite(next)) return;
            if (next !== current) updateSettings({ contextRestartAboveTokens: next });
          }}
        />
      }
    />
  );
}

function ExternalHistoryRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const isProjectScope = useIsProjectScope();
  if (
    isProjectScope ||
    !connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.externalHistory === 1,
    )
  ) {
    return null;
  }
  return (
    <SettingsRow
      {...setting("external-history")}
      description={gt`Automatically find and search agent conversations on an environment. Sources stay in place.`}
      control={
        <div className="flex flex-wrap gap-2">
          {connectedEnvironments.map((environment) => (
            <ExternalHistoryButton
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={environment.label}
            />
          ))}
        </div>
      }
    />
  );
}

function PstackRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["pstackEnabled"]}
      {...setting("pstack")}
      description={gt`Offer the pstack plugin's workflows as skills in every provider. Install pstack and choose its models in Settings → Plugins.`}
      resetAction={
        settings.pstackEnabled !== DEFAULT_UNIFIED_SETTINGS.pstackEnabled ? (
          <SettingResetButton
            ariaLabel={gt`Reset pstack to default`}
            onClick={() =>
              updateSettings({ pstackEnabled: DEFAULT_UNIFIED_SETTINGS.pstackEnabled })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["pstackEnabled"]}
          checked={settings.pstackEnabled}
          onCheckedChange={(checked) => updateSettings({ pstackEnabled: Boolean(checked) })}
          aria-label="pstack"
        />
      }
    />
  );
}

function AgentGitHubReadGateRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["enableAgentGitHubReadGate"]}
      {...setting("agent-github-reads")}
      description={gt`T3 sends supported ${{
        command: "gh",
      }} reads from local agent sessions to its shared PR tools. Turn this off to allow direct reads. The change applies when an agent session next starts.`}
      resetAction={
        settings.enableAgentGitHubReadGate !== DEFAULT_SERVER_SETTINGS.enableAgentGitHubReadGate ? (
          <SettingResetButton
            ariaLabel={gt`Reset default GitHub read gate to default`}
            onClick={() =>
              updateSettings({
                enableAgentGitHubReadGate: DEFAULT_SERVER_SETTINGS.enableAgentGitHubReadGate,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["enableAgentGitHubReadGate"]}
          aria-label={gt`Send agents' GitHub reads through T3`}
          checked={settings.enableAgentGitHubReadGate}
          onCheckedChange={(enabled) => updateSettings({ enableAgentGitHubReadGate: enabled })}
        />
      }
    />
  );
}
