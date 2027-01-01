import { useAtomValue } from "@effect/atom-react";
import {
  externalHistoryNeedsPlugin,
  externalHistoryPluginNotice,
} from "@t3tools/client-runtime/externalHistory";
import { pluginLists } from "@t3tools/client-runtime/pluginCatalog";
import {
  pluginActionKey,
  pluginRollbackKinds,
  pluginRow,
  pluginSourceChanges,
} from "@t3tools/client-runtime/pluginCatalog/actions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { EvaluationsPluginSection } from "./EvaluationsPluginSection.tsx";
import {
  ActionRow,
  FieldRow,
  Note,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  ToggleRow,
} from "./controls.tsx";
import { SettingsFilterBar, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { PluginGenerationSettings } from "./PluginGenerationSettings.tsx";
import { PluginIcon } from "./PluginIcon.tsx";
import { usePlugins, useServerRestart } from "./plugins.ts";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";
import { usePluginsStartupBody } from "./usePluginsStartupBody.ts";

export const PLUGINS_TITLE = msg("Plugins");

const PLUGIN_ROW_ICON_SIZE = 40;
// A 44 pt target that takes no more room than the title it sits beside.
const CHECK_LAYOUT = {
  minHeight: 44,
  marginTop: -14,
  marginBottom: -14,
  paddingLeft: 8,
  paddingRight: 8,
  justifyContent: "center",
} as const;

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
    <GroupedSection>
      <GroupedRow
        icon="arrow.clockwise"
        title={title}
        titleLines={0}
        subtitle={m(
          msg("Plugin changes start after the restart. Restarting stops running agents."),
        )}
        subtitleLines={0}
        accessory={
          <View>
            <Button
              compact
              tone="primary"
              label={m(msg({ context: "verb, restarts the server" })`Restart`)}
              disabled={props.disabled}
              onPress={restart.ask}
            />
          </View>
        }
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
  const theme = useTheme();
  const size = useTextRoles();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const plugins = usePlugins(environmentId, label);
  const { catalog, pending } = plugins;
  const startup = usePluginsStartupBody(environmentId, catalog);
  const [query, setQuery] = useState("");
  const historyNeedsPlugin = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    externalHistoryNeedsPlugin,
  );
  const installedTitle = named
    ? m(msg`Installed on ${{ environment: label }}`)
    : m(msg("Installed"));
  if (!catalog) {
    return (
      <SettingsSectionViews sectionId="plugins" environmentId={environmentId}>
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
      </SettingsSectionViews>
    );
  }
  const { installed, available } = pluginLists(catalog, query);
  const searching = query.trim().length > 0;
  const rollbackKinds = plugins.canChange
    ? pluginRollbackKinds(catalog).filter((kind) => !catalog.overridden[kind])
    : [];
  const failing = catalog.registries.filter((registry) => registry.enabled && registry.problem);
  const row = (plugin: PluginCatalogEntry) => {
    const { action, text, danger } = pluginRow(catalog, plugin, plugins.canChange);
    const working = action !== undefined && pending === pluginActionKey(action, plugin);
    return (
      <GroupedRow
        key={`${plugin.registryId ?? ""}:${plugin.pluginId}`}
        leading={<PluginIcon plugin={plugin} size={PLUGIN_ROW_ICON_SIZE} />}
        title={plugin.title}
        titleLines={2}
        subtitle={m(text)}
        {...(danger ? { subtitleColor: theme.danger } : {})}
        {...(action === undefined
          ? {}
          : {
              accessory: (
                <View>
                  <Button
                    compact
                    tone={action === "update" ? "primary" : "secondary"}
                    label={m(
                      action === "update"
                        ? working
                          ? msg("Updating…")
                          : msg("Update")
                        : working
                          ? msg("Installing…")
                          : msg({ context: "verb, installs a plugin" })`Install`,
                    )}
                    disabled={pending !== null}
                    onPress={() => void plugins.perform(action, catalog, plugin)}
                  />
                </View>
              ),
            })}
        chevron={action === undefined}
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
      <GroupedSection key="search">
        <FieldRow
          placeholder={m(msg("Search plugins"))}
          defaultValue={query}
          verbatim
          onChange={setQuery}
        />
      </GroupedSection>
      <SettingsSectionViews sectionId="plugins" environmentId={environmentId}>
        <GroupedSection
          separated
          title={installedTitle}
          trailing={
            <Pressable
              disabled={pending !== null}
              onPress={plugins.checkForUpdates}
              layout={CHECK_LAYOUT}
            >
              <Text
                fontSize={size("footnote")}
                fontWeight="medium"
                color={pending === null ? theme.primaryText : theme.muted}
              >
                {pending === "refresh"
                  ? m(msg("Checking for updates…"))
                  : m(msg("Check for updates"))}
              </Text>
            </Pressable>
          }
        >
          {installed.length === 0 ? (
            <GroupedRow key="empty" title={m(msg("No plugins installed."))} disabled />
          ) : (
            installed.map(row)
          )}
        </GroupedSection>
      </SettingsSectionViews>
      {available.length === 0 && failing.length === 0 ? null : (
        <SettingsSectionViews sectionId="plugins-available" environmentId={environmentId}>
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
        </SettingsSectionViews>
      )}
      {searching && available.length === 0 && installed.length === 0 ? (
        <Note key="no-match">{m(msg("No plugins match your search."))}</Note>
      ) : null}
      {searching || rollbackKinds.length === 0 ? null : (
        <GroupedSection key="rollback" separated>
          {rollbackKinds.map((kind) => (
            <ActionRow
              key={kind}
              icon="arrow.uturn.backward"
              title={m(
                kind === "provider"
                  ? msg("Roll back provider plugins")
                  : msg("Roll back app plugins"),
              )}
              busy={pending === `rollback:${kind}`}
              spinner
              disabled={pending !== null}
              onPress={() => void plugins.rollback(catalog, kind)}
            />
          ))}
        </GroupedSection>
      )}
      <SettingsSectionViews
        key="startup"
        sectionId="plugins-startup"
        environmentId={environmentId}
        body={startup}
      />
      {searching ? null : (
        <SettingsSectionViews
          key="sources"
          sectionId="plugin-sources"
          environmentId={environmentId}
        >
          <GroupedSection
            separated
            title={named ? m(msg`Sources for ${{ environment: label }}`) : m(msg("Sources"))}
            footer={m(msg`Where ${{ environment: label }} finds plugins and updates.`)}
          >
            {catalog.registries.flatMap((registry) => {
              const changes = pluginSourceChanges(registry);
              const source =
                registry.official || !registry.url
                  ? registry.name
                  : `${registry.name} · ${registry.url}`;
              return [
                <ToggleRow
                  key={`toggle:${registry.id}`}
                  title={registry.name}
                  description={
                    registry.enabled && registry.problem
                      ? registry.problem
                      : registry.url || m(msg("Set outside T3 Code"))
                  }
                  value={registry.enabled}
                  disabled={!plugins.canChange || !changes.toggle || pending !== null}
                  onChange={(enabled) => void plugins.setSourceEnabled(registry, enabled)}
                />,
                ...(plugins.canChange && changes.remove
                  ? [
                      <ActionRow
                        key={`remove:${registry.id}`}
                        icon="trash"
                        destructive
                        title={m(msg`Remove ${{ name: source }}`)}
                        busy={pending === `source:${registry.id}`}
                        spinner
                        disabled={pending !== null}
                        onPress={() => void plugins.removeSource(catalog, registry)}
                      />,
                    ]
                  : []),
              ];
            })}
            {plugins.canChange ? (
              <ActionRow
                key="add-source"
                icon="plus"
                title={m(msg("Add source"))}
                busy={
                  pending === "previewRegistry" || pending === "addRegistry" || pending === "addUrl"
                }
                spinner
                disabled={pending !== null}
                onPress={() => void plugins.addSource(catalog)}
              />
            ) : null}
          </GroupedSection>
        </SettingsSectionViews>
      )}
    </View>
  );
}
