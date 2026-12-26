import {
  generationPluginIds,
  pluginGenerationNotice,
  pluginGenerationPausedLabel,
  pluginGenerationUsageLabel,
  supportsPluginGeneration,
  uniformPluginGeneration,
  usesPluginGeneration,
} from "@t3tools/client-runtime/pluginGeneration";
import {
  DEFAULT_PLUGIN_DAILY_CALL_LIMIT,
  resolvePluginGeneration,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { pluginGeneration } from "../../state/pluginGeneration";
import { useEnvironmentQuery } from "../../state/query";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { uniformMobileSetting, type ScopedMobileSettingsTarget } from "./settings-scoped-server";

const DAILY_LIMIT_CHOICES = [10, 25, DEFAULT_PLUGIN_DAILY_CALL_LIMIT, 100, 250, 500];

export function PluginGenerationSettings(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly projectSelected: boolean;
  readonly disabled: boolean;
  readonly pauseDisabled: boolean;
  readonly write: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const pluginIds = generationPluginIds(
    props.targets.map((target) => target.environment.serverConfig),
  );
  const supported = props.targets.filter((target) =>
    supportsPluginGeneration(target.environment.serverConfig),
  );
  const notice = pluginGenerationNotice(
    props.targets.map((target) => target.environment),
    m,
  );
  return (
    <>
      <SettingsSection
        title={gt`Plugin model use`}
        footer={gt`Plugins call models on their own only when you turn them on here. Agent runs they start in threads are not paused, limited or counted.`}
      >
        <SettingsSwitchRow
          icon="pause.fill"
          label={gt`Pause plugin model use`}
          subtitle={
            props.projectSelected
              ? gt`Environment-wide setting. Select All projects to change it.`
              : gt`Stop every plugin's own model calls. Thread titles, commit messages and T3 Code's other text generation continue.`
          }
          value={supported.length > 0 && uniformMobileSetting(supported, "pausePluginGeneration")}
          disabled={props.pauseDisabled || supported.length === 0}
          onValueChange={(value) => props.write({ pausePluginGeneration: value })}
        />
        {notice === null ? null : (
          <Text className="px-4 pb-3 text-sm text-foreground-muted">{notice}</Text>
        )}
      </SettingsSection>
      {pluginIds.map((pluginId) => (
        <PluginGenerationSection key={pluginId} {...props} pluginId={pluginId} />
      ))}
    </>
  );
}

function PluginGenerationSection(props: {
  readonly pluginId: string;
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly projectSelected: boolean;
  readonly disabled: boolean;
  readonly write: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { pluginId, disabled } = props;
  const [choosingLimit, setChoosingLimit] = useState(false);
  const installed = props.targets.filter((target) =>
    usesPluginGeneration(target.environment.serverConfig, pluginId),
  );
  const { enabled, dailyCallLimit } = uniformPluginGeneration(
    installed.map((target) => target.settings),
    pluginId,
  );
  const update = (patch: { enabled?: boolean; dailyCallLimit?: number }) =>
    props.write({ pluginGeneration: { [pluginId]: patch } });
  const environments = [
    ...new Map(installed.map((target) => [target.environment.environmentId, target])).values(),
  ];
  const paused = pluginGenerationPausedLabel(
    environments.map(({ environment, settings }) => ({ label: environment.label, settings })),
    m,
  );
  return (
    <SettingsSection title={pluginId}>
      <SettingsSwitchRow
        icon="bolt.circle"
        label={gt`Call a model in the background`}
        subtitle={
          props.projectSelected
            ? gt`Environment-wide setting. Select All projects to change it.`
            : undefined
        }
        value={enabled}
        disabled={disabled}
        onValueChange={(value) => update({ enabled: value })}
      />
      <SettingsRow
        icon="chart.bar.xaxis"
        label={gt`Daily call limit`}
        value={dailyCallLimit === null ? gt`Mixed` : String(dailyCallLimit)}
        onPress={() => setChoosingLimit(!choosingLimit)}
      />
      {choosingLimit
        ? [
            ...new Set([
              ...DAILY_LIMIT_CHOICES,
              ...(dailyCallLimit === null ? [] : [dailyCallLimit]),
            ]),
          ]
            .sort((left, right) => left - right)
            .map((limit) => (
              <SettingsChoiceRow
                key={limit}
                label={String(limit)}
                selected={limit === dailyCallLimit}
                separated
                disabled={disabled}
                onPress={() => update({ dailyCallLimit: limit })}
              />
            ))
        : null}
      {paused === null ? null : (
        <Text className="px-4 pb-3 text-sm font-t3-medium text-foreground">{paused}</Text>
      )}
      {environments.map((target) => (
        <PluginUsage
          key={target.environment.environmentId}
          pluginId={pluginId}
          target={target}
          showLabel={environments.length > 1}
        />
      ))}
    </SettingsSection>
  );
}

function PluginUsage(props: {
  readonly pluginId: string;
  readonly target: ScopedMobileSettingsTarget;
  readonly showLabel: boolean;
}) {
  const m = useMessages();
  const { environment, settings } = props.target;
  const usage = useEnvironmentQuery(
    pluginGeneration.usage({ environmentId: environment.environmentId, input: {} }),
  );
  const { dailyCallLimit } = resolvePluginGeneration(settings, props.pluginId);
  const text =
    usage.data === null
      ? usage.error
      : pluginGenerationUsageLabel(usage.data, props.pluginId, dailyCallLimit, m);
  if (text === null) return null;
  return (
    <Text className="px-4 pb-3 text-sm text-foreground-muted">
      {props.showLabel ? `${environment.label}: ${text}` : text}
    </Text>
  );
}
