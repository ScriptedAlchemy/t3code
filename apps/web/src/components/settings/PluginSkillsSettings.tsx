import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { SkillsLibraryRows } from "./SkillsLibrarySettings";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function PluginSkillsSettings() {
  const gt = useGT();
  return (
    <SettingsSection title={gt`Skills`}>
      <PstackRow />
      <SkillsLibraryRows />
    </SettingsSection>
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
      description={gt`Offer the pstack plugin's workflows as skills in every provider. Install pstack above and choose its models on its page.`}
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
