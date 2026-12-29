import { useAtomValue } from "@effect/atom-react";
import {
  externalHistoryNeedsPlugin,
  externalHistoryPluginNotice,
} from "@t3tools/client-runtime/externalHistory";
import { pluginLists } from "@t3tools/client-runtime/pluginCatalog";
import { pluginStatus } from "@t3tools/client-runtime/pluginCatalog/actions";
import { secretApprovalPluginDownNotice } from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { EvaluationsPluginSection } from "./EvaluationsPluginSection.tsx";
import { ActionRow, Note, SETTINGS_SECTION_GAP, SettingsPage } from "./controls.tsx";
import { SettingsFilterBar, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { PluginGenerationSettings } from "./PluginGenerationSettings.tsx";
import { usePlugins, useServerRestart } from "./plugins.ts";

export const PLUGINS_TITLE = msg("Plugins");

/** The Android icon set has no puzzle piece. */
export const PLUGIN_ICON = Platform.OS === "ios" ? "puzzlepiece.extension" : "cable.connector";

/** apps/mobile's Settings → Plugins list. A plugin's page holds what can be done with it. */
export function PluginsScreen() {
  const m = useMessages();
  const { availableTargets, selectedTargets } = useSettingsScopeFilter();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const named = presentations.size > 1;
  return (
    <View layout={{ flex: 1 }}>
      <SettingsFilterBar title={m(PLUGINS_TITLE)} projects={false} />
      <SettingsPage lazy>
        {Array.from(presentations, ([environmentId, { entry }]) => (
          // A restarting environment is disconnected, so it is not among the targets.
          <RestartingSection
            key={`restarting:${environmentId}`}
            environmentId={environmentId}
            label={entry.target.label}
          />
        ))}
        {selectedTargets.length === 0 ? (
          <Note key="none">
            {availableTargets.length === 0
              ? m(msg("No connected environments."))
              : m(msg("Use the filter above to select a connected environment."))}
          </Note>
        ) : null}
        {selectedTargets.map(({ environmentId, label }) => (
          <EvaluationsPluginSection
            key={`evaluations:${environmentId}`}
            environmentId={environmentId}
            label={label}
          />
        ))}
        {selectedTargets.map(({ environmentId, label, serverConfig }) =>
          serverConfig.environment.capabilities.pluginCatalog === true ? (
            <EnvironmentPlugins
              key={environmentId}
              environmentId={environmentId}
              label={label}
              named={named}
            />
          ) : (
            <Note key={environmentId}>
              {m(msg`Update T3 Code on ${{ environment: label }} to manage its plugins here.`)}
            </Note>
          ),
        )}
        {/* Fork-only plugin entry point. Keep it when aligning with upstream: plugins call no
            model until the user allows it here, and a phone may be their only client. */}
        <PluginGenerationSettings key="model-use" />
      </SettingsPage>
    </View>
  );
}

export function RestartingSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const m = useMessages();
  const restarting = useAtomValue(serverEnvironment.restartingAtom(props.environmentId));
  if (!restarting) return null;
  const title = m(msg`Restarting T3 Code on ${{ environment: props.label }}…`);
  return (
    <GroupedSection footer={m(msg("This page reconnects by itself."))}>
      <ActionRow
        icon="arrow.clockwise"
        title={title}
        busyTitle={title}
        busy
        spinner
        onPress={() => {}}
      />
    </GroupedSection>
  );
}

/** Plugin changes wait for a restart. A server nothing starts again has no button for it. */
export function RestartSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const restart = useServerRestart(props.environmentId, props.label);
  const title = m(msg`Restart T3 Code on ${{ environment: props.label }} to finish`);
  if (!restart.available) return <Note>{title}</Note>;
  return (
    <GroupedSection
      footer={m(msg("Plugin changes start after the restart. Restarting stops running agents."))}
    >
      <ActionRow
        icon="arrow.clockwise"
        title={title}
        disabled={props.disabled}
        onPress={restart.ask}
      />
    </GroupedSection>
  );
}

function EnvironmentPlugins(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly named: boolean;
}) {
  const { environmentId, label, named } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const plugins = usePlugins(environmentId, label);
  const { catalog, pending } = plugins;
  const historyNeedsPlugin = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    externalHistoryNeedsPlugin,
  );
  const approvalPluginDown = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.secretApprovalPluginDown === true,
  );
  const installedTitle = named
    ? m(msg`Installed on ${{ environment: label }}`)
    : m(msg("Installed"));
  if (!catalog) {
    return (
      <GroupedSection title={installedTitle} problem={plugins.error ?? undefined}>
        <ActionRow
          icon="arrow.clockwise"
          title={plugins.error === null ? m(msg("Loading plugins…")) : m(msg("Try again"))}
          busyTitle={m(msg("Loading plugins…"))}
          busy={plugins.isLoading}
          spinner
          onPress={plugins.retry}
        />
      </GroupedSection>
    );
  }
  const { installed, available } = pluginLists(catalog, "");
  const failing = catalog.registries.filter((registry) => registry.enabled && registry.problem);
  const row = (plugin: PluginCatalogEntry) => {
    const status = pluginStatus(plugin);
    const subtitle = status === null ? plugin.installed?.releaseId : m(status.text);
    return (
      <GroupedRow
        key={`${plugin.registryId ?? ""}:${plugin.pluginId}`}
        icon={plugin.kind === "provider" ? "person.crop.circle" : PLUGIN_ICON}
        title={plugin.title}
        {...(subtitle === undefined ? {} : { subtitle })}
        chevron
        onPress={() =>
          navigation.push("Plugin", {
            environmentId,
            pluginId: plugin.pluginId,
            ...(plugin.registryId === undefined ? {} : { source: plugin.registryId }),
          })
        }
      />
    );
  };
  return (
    // One child of the page, so it spaces its own sections.
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {catalog.restartRequired ? (
        <RestartSection environmentId={environmentId} label={label} disabled={pending !== null} />
      ) : null}
      {historyNeedsPlugin ? <Note>{m(externalHistoryPluginNotice)}</Note> : null}
      {approvalPluginDown ? <Note>{m(secretApprovalPluginDownNotice)}</Note> : null}
      <GroupedSection separated title={installedTitle}>
        {installed.length === 0 ? (
          <GroupedRow key="empty" title={m(msg("No plugins installed."))} disabled />
        ) : (
          installed.map(row)
        )}
        <ActionRow
          key="refresh"
          icon="arrow.clockwise"
          title={m(msg("Check for updates"))}
          busyTitle={m(msg("Checking for updates…"))}
          busy={pending === "refresh"}
          spinner
          disabled={pending !== null}
          onPress={plugins.checkForUpdates}
        />
      </GroupedSection>
      {available.length === 0 && failing.length === 0 ? null : (
        <GroupedSection
          separated
          title={
            named
              ? m(msg`Available for ${{ environment: label }}`)
              : m(msg({ context: "plugins you can install" })`Available`)
          }
          problem={
            failing.length === 0
              ? undefined
              : m(
                  msg`Some plugins may be missing because T3 Code couldn't read all of ${{ sources: failing.map(({ name }) => name).join(", ") }}.`,
                )
          }
        >
          {available.map(row)}
        </GroupedSection>
      )}
    </View>
  );
}
