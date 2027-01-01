import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  generationPluginIds,
  pluginDailyLimitOptions,
  pluginGenerationNotice,
  pluginGenerationPatchFor,
  pluginGenerationPausedLabel,
  pluginGenerationTargets,
  pluginGenerationUsageLabel,
  pluginPauseTargets,
} from "@t3tools/client-runtime/pluginGeneration";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { pluginGeneration } from "../../state/pluginGeneration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { SETTINGS_SECTION_GAP, TextBlock } from "./controls.tsx";
import { useSettingsEnvironments } from "./providers.ts";
import { ScopedSettingChoice } from "./ScopedSettingChoice.tsx";
import { ScopedSettingSwitch } from "./ScopedSettingSwitch.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

const update = ({ environmentId, config }: ProvidersEnvironment, patch: ServerSettingsPatch) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId, input: { patch: pluginGenerationPatchFor(config, patch) } },
    { reportFailure: false },
  );

/**
 * apps/mobile's Plugin model use: the host's limits on what plugins may spend on models. These are
 * environment-wide, and this page has no project filter, so a project picked elsewhere is ignored.
 */
export function PluginGenerationSettings() {
  const m = useMessages();
  const environments = useSettingsEnvironments().filter(({ config }) => config !== null);
  if (environments.length === 0) return null;
  const notice = pluginGenerationNotice(
    environments.map(({ label, config }) => ({ label, serverConfig: config })),
    m,
  );
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <GroupedSection
        separated
        title={m(msg("Plugin model use"))}
        footer={[
          m(
            msg(
              "Stop every plugin's own model calls. Thread titles, commit messages and T3 Code's other text generation continue.",
            ),
          ),
          m(
            msg(
              "Plugins call models on their own only when you turn them on here. Agent runs they start in threads are not paused, limited or counted.",
            ),
          ),
        ].join("\n")}
      >
        <ScopedSettingSwitch
          title={m(msg("Pause plugin model use"))}
          targets={pluginPauseTargets(environments)}
          write={(environment, on) => update(environment, { pausePluginGeneration: on })}
        />
        {notice === null ? null : <TextBlock lines={[notice]} />}
      </GroupedSection>
      {generationPluginIds(environments.map(({ config }) => config)).map((pluginId) => (
        <PluginSection key={pluginId} pluginId={pluginId} environments={environments} />
      ))}
    </View>
  );
}

export function PluginModelUse(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
}) {
  const environments = useSettingsEnvironments().filter(
    ({ environmentId }) => environmentId === props.environmentId,
  );
  return <PluginSection pluginId={props.pluginId} environments={environments} detail />;
}

function PluginSection(props: {
  readonly detail?: boolean;
  readonly pluginId: string;
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
}) {
  const { pluginId } = props;
  const m = useMessages();
  const { enabled, dailyCallLimit } = pluginGenerationTargets(props.environments, pluginId);
  // Only on servers too old to enforce these, which the notice above names.
  if (enabled.length === 0) return null;
  const paused = pluginGenerationPausedLabel(
    enabled.flatMap(({ environment: { label, config } }) =>
      config === null ? [] : [{ label, settings: config.settings }],
    ),
    m,
  );
  return (
    <SettingsSectionViews
      sectionId="plugin-models"
      environmentId={
        props.detail && props.environments.length === 1
          ? props.environments[0]!.environmentId
          : null
      }
    >
      <GroupedSection separated title={props.detail ? m(msg("Model use")) : pluginId}>
        <ScopedSettingSwitch
          title={m(msg("Call a model in the background"))}
          targets={enabled}
          write={(environment, on) =>
            update(environment, { pluginGeneration: { [pluginId]: { enabled: on } } })
          }
        />
        <ScopedSettingChoice
          label={m(msg("Daily call limit"))}
          targets={dailyCallLimit}
          options={pluginDailyLimitOptions(dailyCallLimit.map(({ value }) => value))}
          text={String}
          write={(environment, limit) =>
            update(environment, { pluginGeneration: { [pluginId]: { dailyCallLimit: limit } } })
          }
        />
        {paused === null ? null : (
          <TextBlock lines={[props.detail ? m(msg("Paused for all plugins.")) : paused]} />
        )}
        {dailyCallLimit.map(({ environment, value }) => (
          <PluginUsage
            key={environment.environmentId}
            pluginId={pluginId}
            environment={environment}
            limit={value}
            showLabel={dailyCallLimit.length > 1}
          />
        ))}
      </GroupedSection>
    </SettingsSectionViews>
  );
}

function PluginUsage(props: {
  readonly pluginId: string;
  readonly environment: ProvidersEnvironment;
  readonly limit: number;
  readonly showLabel: boolean;
}) {
  const m = useMessages();
  const { environmentId, label } = props.environment;
  const result = useAtomValue(pluginGeneration.usage({ environmentId, input: {} }));
  const usage = AsyncResult.getOrElse(result, () => null);
  const text =
    usage !== null
      ? pluginGenerationUsageLabel(usage, props.pluginId, props.limit, m)
      : result._tag === "Failure"
        ? (errorDisplayMessage(Cause.squash(result.cause), m) ??
          m(msg("The environment request failed.")))
        : m(msg("Loading…"));
  return <TextBlock lines={[props.showLabel ? `${label}: ${text}` : text]} />;
}
