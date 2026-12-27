import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function AgentGitHubReadSettings() {
  const gt = useGT();
  return (
    <SettingsSection title={gt`Agent tools`}>
      <AgentGitHubReadGateRow />
    </SettingsSection>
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
