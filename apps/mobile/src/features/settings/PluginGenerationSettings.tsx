import {
  generationPluginIds,
  pluginGenerationUsageLabel,
  uniformPluginGeneration,
  usesPluginGeneration,
} from "@t3tools/client-runtime/pluginGeneration";
import {
  DEFAULT_PLUGIN_DAILY_CALL_LIMIT,
  resolvePluginGeneration,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { pluginGeneration } from "../../state/pluginGeneration";
import { useEnvironmentQuery } from "../../state/query";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

const DAILY_LIMIT_CHOICES = [10, 25, DEFAULT_PLUGIN_DAILY_CALL_LIMIT, 100, 250, 500];

export function PluginGenerationSettings(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly paused: boolean | null;
  readonly projectSelected: boolean;
  readonly disabled: boolean;
  readonly pauseDisabled: boolean;
  readonly write: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const pluginIds = generationPluginIds(
    props.targets.map((target) => target.environment.serverConfig),
  );
  return (
    <>
      <SettingsSection
        title={gt`Plugin model use`}
        footer={
          pluginIds.length === 0
            ? gt`No installed plugin calls a model in the background.`
            : undefined
        }
      >
        <SettingsSwitchRow
          icon="pause.fill"
          label={gt`Pause plugin model use`}
          subtitle={
            props.projectSelected
              ? gt`Environment-wide setting. Select All projects to change it.`
              : gt`Stop every plugin's own model calls. Agent runs that plugins start in threads continue, and so do thread titles, commit messages and T3 Code's other text generation.`
          }
          value={props.paused}
          disabled={props.pauseDisabled}
          onValueChange={(value) => props.write({ pausePluginGeneration: value })}
        />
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
  readonly disabled: boolean;
  readonly write: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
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
  return (
    <SettingsSection title={pluginId}>
      <SettingsSwitchRow
        icon="bolt.circle"
        label={gt`Call a model in the background`}
        subtitle={gt`Agent runs it starts in threads are not limited or counted.`}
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
