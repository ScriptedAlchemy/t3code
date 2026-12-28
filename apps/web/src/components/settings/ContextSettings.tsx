import {
  MAX_CONTEXT_RESTART_ABOVE_TOKENS,
  MIN_CONTEXT_RESTART_ABOVE_TOKENS,
} from "@t3tools/contracts/settings";
import {
  EXTERNAL_HISTORY_PLUGIN_ID,
  externalHistoryNeedsPlugin,
  externalHistoryPluginNotice,
} from "@t3tools/client-runtime/externalHistory";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { Button } from "../ui/button";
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
  const m = useMessages();
  const setting = useSearchableSetting();
  const { connectedEnvironments, scope } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";

  const missing = connectedEnvironments.filter(({ serverConfig }) =>
    externalHistoryNeedsPlugin(serverConfig),
  );
  if (
    isProjectScope ||
    (missing.length === 0 &&
      !connectedEnvironments.some(
        (environment) => environment.serverConfig?.environment.capabilities.externalHistory === 1,
      ))
  ) {
    return null;
  }
  return (
    <SettingsRow
      {...setting("external-history")}
      description={gt`Automatically find and search agent conversations on an environment. Sources stay in place.`}
      status={
        missing.length === 0
          ? null
          : `${missing.map(({ label }) => label).join(", ")}: ${m(externalHistoryPluginNotice)}`
      }
      control={
        <div className="flex flex-wrap gap-2">
          {connectedEnvironments
            .filter(
              ({ serverConfig }) =>
                serverConfig?.environment.capabilities.externalHistory === 1 ||
                externalHistoryNeedsPlugin(serverConfig),
            )
            .map(({ environmentId, label }) => (
              <Button
                key={environmentId}
                variant="outline"
                size="sm"
                render={
                  <Link
                    to="/settings/plugins/$"
                    params={{ _splat: EXTERNAL_HISTORY_PLUGIN_ID }}
                    search={{ machine: environmentId, project: undefined, checkout: undefined }}
                  />
                }
              >
                {label}
              </Button>
            ))}
        </div>
      }
    />
  );
}
