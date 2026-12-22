import {
  generationPluginIds,
  pluginGenerationUsageLabel,
  uniformPluginGeneration,
  usesPluginGeneration,
} from "@t3tools/client-runtime/pluginGeneration";
import {
  DEFAULT_PLUGIN_DAILY_CALL_LIMIT,
  MAX_PLUGIN_DAILY_CALL_LIMIT,
  resolvePluginGeneration,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { pluginGeneration } from "../../state/pluginGeneration";
import { useEnvironmentQuery } from "../../state/query";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Host-owned limits on plugin model calls. A plugin's own settings page cannot change them. */
export function PluginGenerationSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const pluginIds = generationPluginIds(
    connectedEnvironments.map((environment) => environment.serverConfig),
  );
  return (
    <SettingsSection title={gt`Plugin model use`}>
      <SettingsRow
        serverScoped
        settingKeys={["pausePluginGeneration"]}
        {...setting("plugin-model-use")}
        description={gt`Stop every plugin's own model calls. Agent runs that plugins start in threads continue, and so do thread titles, commit messages and T3 Code's other text generation.`}
        control={
          <ScopedSwitch
            settingKeys={["pausePluginGeneration"]}
            aria-label={gt`Pause plugin model use`}
            checked={settings.pausePluginGeneration}
            onCheckedChange={(paused) => updateSettings({ pausePluginGeneration: paused })}
          />
        }
      />
      {pluginIds.length === 0 ? (
        <p className="px-4 py-3 text-xs text-muted-foreground sm:px-5">
          <T>No installed plugin calls a model in the background.</T>
        </p>
      ) : (
        pluginIds.map((pluginId) => <PluginGenerationRow key={pluginId} pluginId={pluginId} />)
      )}
    </SettingsSection>
  );
}

function PluginGenerationRow({ pluginId }: { readonly pluginId: string }) {
  const gt = useGT();
  const updateSettings = useUpdateScopedSettings();
  const { targets, connectedEnvironments } = useSettingsScope();
  const installed = connectedEnvironments.flatMap(({ environmentId, label, serverConfig }) => {
    if (!usesPluginGeneration(serverConfig, pluginId)) return [];
    // Targets show a save before its environment confirms it.
    const target = targets.find((candidate) => candidate.environmentId === environmentId);
    return target ? [{ environmentId, label, settings: target.settings }] : [];
  });
  const { enabled, dailyCallLimit } = uniformPluginGeneration(
    installed.map((environment) => environment.settings),
    pluginId,
  );
  const update = (patch: { enabled?: boolean; dailyCallLimit?: number }) =>
    updateSettings({ pluginGeneration: { [pluginId]: patch } });
  return (
    <SettingsRow
      serverScoped
      settingKeys={["pluginGeneration"]}
      mixed={enabled === null || dailyCallLimit === null}
      title={pluginId}
      description={gt`Let this plugin call a model, up to a daily number of calls. Agent runs it starts in threads are not limited or counted.`}
      status={installed.map((environment) => (
        <PluginUsage
          key={environment.environmentId}
          pluginId={pluginId}
          environmentId={environment.environmentId}
          label={installed.length > 1 ? environment.label : null}
          limit={resolvePluginGeneration(environment.settings, pluginId).dailyCallLimit}
        />
      ))}
      resetAction={
        dailyCallLimit !== DEFAULT_PLUGIN_DAILY_CALL_LIMIT ? (
          <SettingResetButton
            ariaLabel={gt`Reset daily call limit for ${{ pluginId }} to default`}
            onClick={() => update({ dailyCallLimit: DEFAULT_PLUGIN_DAILY_CALL_LIMIT })}
          />
        ) : null
      }
      control={
        <div className="flex items-center justify-end gap-3">
          <div className="w-20">
            <NumberField
              value={dailyCallLimit}
              min={1}
              max={MAX_PLUGIN_DAILY_CALL_LIMIT}
              size="sm"
              onValueCommitted={(value) => {
                if (value === null || !Number.isInteger(value) || value === dailyCallLimit) return;
                update({ dailyCallLimit: value });
              }}
            >
              <NumberFieldGroup>
                <NumberFieldInput
                  aria-label={gt`Daily call limit for ${{ pluginId }}`}
                  placeholder={dailyCallLimit === null ? gt`Mixed` : undefined}
                  onKeyDown={commitNumberFieldOnEnter}
                />
              </NumberFieldGroup>
            </NumberField>
          </div>
          <Switch
            aria-label={gt`Let ${{ pluginId }} call a model`}
            mixed={enabled === null}
            checked={enabled ?? false}
            onCheckedChange={(checked) => update({ enabled: checked })}
          />
        </div>
      }
    />
  );
}

function PluginUsage({
  pluginId,
  environmentId,
  label,
  limit,
}: {
  readonly pluginId: string;
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly limit: number;
}) {
  const m = useMessages();
  const usage = useEnvironmentQuery(pluginGeneration.usage({ environmentId, input: {} }));
  const text =
    usage.data === null ? usage.error : pluginGenerationUsageLabel(usage.data, pluginId, limit, m);
  if (text === null) return null;
  return <span className="block">{label === null ? text : `${label}: ${text}`}</span>;
}
