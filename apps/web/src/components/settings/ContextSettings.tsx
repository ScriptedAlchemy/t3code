import {
  MAX_CONTEXT_RESTART_ABOVE_TOKENS,
  MIN_CONTEXT_RESTART_ABOVE_TOKENS,
} from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { ExternalHistoryButton } from "../externalHistory/ExternalHistoryDialog";
import { Input } from "../ui/input";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** Continuing large threads from summaries, and searching conversations outside T3. */
export function ContextSettings() {
  const gt = useGT();
  return (
    <SettingsSection title={gt`LCM (lossless context management)`}>
      <ContextRestartRow />
      <ExternalHistoryRow />
    </SettingsSection>
  );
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
  const { connectedEnvironments, scope } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";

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
