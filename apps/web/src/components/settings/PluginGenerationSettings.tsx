import {
  generationPluginIds,
  pluginGenerationNotice,
  pluginGenerationPausedLabel,
  pluginGenerationUsageLabel,
  supportsPluginGeneration,
  uniformPluginGeneration,
  usesPluginGeneration,
} from "@t3tools/client-runtime/pluginGeneration";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PLUGIN_DAILY_CALL_LIMIT,
  MAX_PLUGIN_DAILY_CALL_LIMIT,
  resolvePluginGeneration,
} from "@t3tools/contracts/settings";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { pluginGeneration } from "../../state/pluginGeneration";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
  useSettingsControlLock,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useUpdateScopedSettings } from "./useScopedSettings";

/** Host-owned limits on plugin model calls. A plugin's own settings page cannot change them. */
export function PluginGenerationSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const updateSettings = useUpdateScopedSettings();
  const { targets, connectedEnvironments } = useSettingsScope();
  const supported = new Set(
    connectedEnvironments.flatMap(({ environmentId, serverConfig }) =>
      supportsPluginGeneration(serverConfig) ? [environmentId] : [],
    ),
  );
  const pauses = targets.flatMap(({ environmentId, settings }) =>
    supported.has(environmentId) ? [settings.pausePluginGeneration] : [],
  );
  const mixed = pauses.some((paused) => paused !== pauses[0]);
  const notice = pluginGenerationNotice(connectedEnvironments, m);
  const pluginIds = generationPluginIds(
    connectedEnvironments.map((environment) => environment.serverConfig),
  );
  return (
    <SettingsSection
      title={gt`Plugin model use`}
      description={gt`Plugins call models on their own only when you turn them on here. Agent runs they start in threads are not paused, limited or counted.`}
    >
      <ModelUseLockNotice targetId="plugin-model-use" />
      <SettingsRow
        serverScoped
        settingKeys={["pausePluginGeneration"]}
        mixed={mixed}
        {...setting("plugin-model-use")}
        description={gt`Stop every plugin's own model calls. Thread titles, commit messages and T3 Code's other text generation continue.`}
        control={
          <Switch
            aria-label={gt`Pause plugin model use`}
            disabled={supported.size === 0}
            mixed={mixed}
            checked={!mixed && pauses[0] === true}
            onCheckedChange={(paused) => updateSettings({ pausePluginGeneration: paused })}
          />
        }
      />
      {notice === null ? null : (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">{notice}</p>
      )}
      {pluginIds.map((pluginId) => (
        <PluginGenerationRow key={pluginId} pluginId={pluginId} />
      ))}
    </SettingsSection>
  );
}

/** One plugin's own limits, on its page. The pause for every plugin stays on the Plugins page. */
export function PluginModelUse({
  pluginId,
  environmentId,
}: {
  readonly pluginId: string;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  return (
    <SettingsSection
      id="plugin-models"
      title={gt`Model use`}
      description={gt`Agent runs the plugin starts in threads are not limited or counted here.`}
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          render={
            <Link
              to="/settings/plugins"
              search={{ machine: environmentId, project: undefined, checkout: undefined }}
              hash="plugin-model-use"
            />
          }
        >
          <T>Limits for all plugins</T>
        </Button>
      }
    >
      <ModelUseLockNotice targetId="plugin-models" />
      <PluginGenerationRow
        pluginId={pluginId}
        title={gt`Background model calls`}
        pausedLabel={gt`Paused for all plugins.`}
      />
    </SettingsSection>
  );
}

/** Says on the page why these controls are locked: touch screens can't show the rows' tooltips. */
function ModelUseLockNotice({ targetId }: { readonly targetId: string }) {
  const { reason, needsAllProjects } = useSettingsControlLock({
    serverScoped: true,
    settingKeys: ["pluginGeneration"],
  });
  const { environment } = useSettingsScope();
  if (reason === undefined) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-3 text-xs text-muted-foreground sm:px-4">
      <p>{reason}</p>
      {needsAllProjects && environment ? (
        <Button
          size="xs"
          variant="outline"
          render={
            <Link
              to="."
              search={{
                machine: environment.environmentId,
                project: undefined,
                checkout: undefined,
              }}
              hash={targetId}
            />
          }
        >
          <T>Change for all projects</T>
        </Button>
      ) : null}
    </div>
  );
}

function PluginGenerationRow({
  pluginId,
  title = pluginId,
  pausedLabel,
}: {
  readonly pluginId: string;
  readonly title?: string;
  /** Replaces the text that points to the pause switch, where that switch is not on the page. */
  readonly pausedLabel?: string;
}) {
  const gt = useGT();
  const m = useMessages();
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
  const pausedBySwitch = pluginGenerationPausedLabel(installed, m);
  const paused = pausedBySwitch === null ? null : (pausedLabel ?? pausedBySwitch);
  const update = (patch: { enabled?: boolean; dailyCallLimit?: number }) =>
    updateSettings({ pluginGeneration: { [pluginId]: patch } });
  return (
    <SettingsRow
      serverScoped
      settingKeys={["pluginGeneration"]}
      mixed={enabled === null || dailyCallLimit === null}
      title={title}
      description={gt`Let this plugin call a model, up to a daily number of calls.`}
      status={
        <>
          {paused === null ? null : (
            <span className="block font-medium text-foreground">{paused}</span>
          )}
          {installed.map((environment) => (
            <PluginUsage
              key={environment.environmentId}
              pluginId={pluginId}
              environmentId={environment.environmentId}
              label={installed.length > 1 ? environment.label : null}
              limit={resolvePluginGeneration(environment.settings, pluginId).dailyCallLimit}
            />
          ))}
        </>
      }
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
