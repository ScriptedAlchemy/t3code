import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  MAX_CONTEXT_RESTART_ABOVE_TOKENS,
  MIN_CONTEXT_RESTART_ABOVE_TOKENS,
} from "@t3tools/contracts/settings";
import {
  EXTERNAL_HISTORY_PLUGIN_ID,
  externalHistoryNeedsPlugin,
  externalHistoryPluginNotice,
  externalHistoryUpdateNotice,
} from "@t3tools/client-runtime/externalHistory";
import { externalHistoryNeedsUpdate } from "@t3tools/client-runtime/pluginCatalog/screens";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { PluginDetailsLink } from "./PluginsLink";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** Continuing large threads from summaries, and the permission to search conversations outside T3. */
export function ContextSettings() {
  const gt = useGT();
  return (
    <SettingsSection title={gt`LCM (lossless context management)`}>
      <ContextRestartRow />
      <ExternalHistoryRow />
    </SettingsSection>
  );
}

/** The same permission on the plugin's own page. */
export function ExternalHistorySettings() {
  const gt = useGT();
  // The row hides itself before the restart that starts the plugin, and its card must go with it.
  if (useExternalHistoryEnvironments().length === 0) return null;
  return (
    <SettingsSection title={gt`Options`}>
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

/** Where the permission does something, or says that it needs the plugin. No project has its own. */
function useExternalHistoryEnvironments() {
  const { connectedEnvironments, scope } = useSettingsScope();
  if (scope.kind === "project" || scope.kind === "checkout") return [];
  return connectedEnvironments.filter(
    ({ serverConfig }) =>
      serverConfig?.environment.capabilities.externalHistory === 1 ||
      externalHistoryNeedsPlugin(serverConfig),
  );
}

function ExternalHistoryRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const shown = useExternalHistoryEnvironments();
  if (shown.length === 0) return null;
  return (
    <SettingsRow
      {...setting("external-history")}
      description={
        <>
          {gt`Automatically find and search agent conversations on an environment. Sources stay in place.`}
          <span className="mt-1 block">
            {m(
              msg(
                "Makes these sources available to this environment's connected clients and agents with thread access. Source files stay in their existing locations.",
              ),
            )}
          </span>
        </>
      }
    >
      {shown.map((environment) => (
        <ExternalHistoryPermission key={environment.environmentId} environment={environment} />
      ))}
    </SettingsRow>
  );
}

/** The plugin draws the search. The host only keeps the permission that every read needs. */
function ExternalHistoryPermission({
  environment: { environmentId, label, serverConfig },
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const gt = useGT();
  const m = useMessages();
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (enabled: boolean) => {
    setPending(true);
    setError(null);
    const result = await update({
      environmentId,
      input: { patch: { externalHistory: { enabled } } },
    });
    setPending(false);
    if (result._tag === "Failure") setError(String(squashAtomCommandFailure(result)));
  };
  const allow = m(msg("Allow external history search"));
  return (
    <div className="space-y-1 py-2 text-xs text-muted-foreground">
      {externalHistoryNeedsPlugin(serverConfig) ? (
        <p>{`${label}: ${m(externalHistoryPluginNotice)}`}</p>
      ) : (
        <>
          <div className="flex items-center justify-between gap-3 text-sm text-foreground">
            <span>{allow}</span>
            <Switch
              aria-label={`${allow} · ${label}`}
              checked={serverConfig?.settings.externalHistory.enabled === true}
              disabled={pending || !canWrite}
              onCheckedChange={(enabled) => void save(enabled)}
            />
          </div>
          {externalHistoryNeedsUpdate(serverConfig ?? null) ? (
            <p>{m(externalHistoryUpdateNotice)}</p>
          ) : null}
          {!canWrite ? (
            <p>{m(msg("This connection cannot change environment settings."))}</p>
          ) : null}
          {error ? (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          ) : null}
        </>
      )}
      <PluginDetailsLink environmentId={environmentId} pluginId={EXTERNAL_HISTORY_PLUGIN_ID}>
        {gt`Open the plugin on ${{ environment: label }}`}
      </PluginDetailsLink>
    </div>
  );
}
