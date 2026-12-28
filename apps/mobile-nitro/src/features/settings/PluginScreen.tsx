import { useAtomValue } from "@effect/atom-react";
import { EXTERNAL_HISTORY_PLUGIN_ID } from "@t3tools/client-runtime/externalHistory";
import { findCatalogPlugin, pluginOrigin } from "@t3tools/client-runtime/pluginCatalog";
import {
  type PluginAction,
  pluginActions,
  pluginNotes,
} from "@t3tools/client-runtime/pluginCatalog/actions";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ActionRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { pluginActionKey, usePlugins } from "./plugins.ts";
import { ExternalHistoryPermission, PluginOptions } from "./PluginOptions.tsx";
import { RestartingSection, RestartSection } from "./PluginsScreen.tsx";

/** apps/mobile's plugin page: one plugin on one environment. */
export function PluginScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId, pluginId, source } = useRoute().params as SettingsRoutes["Plugin"];
  const label =
    useAtomValue(
      environmentPresentations.presentationsAtom,
      (presentations) => presentations.get(environmentId)?.entry.target.label,
    ) ?? m(msg("Environment"));
  const plugins = usePlugins(environmentId, label);
  const { catalog, pending } = plugins;
  const plugin = catalog && findCatalogPlugin(catalog, pluginId, source);
  // Keeps the title while the page slides away after Uninstall.
  const [title, setTitle] = useState(plugin?.title);
  if (plugin && plugin.title !== title) setTitle(plugin.title);
  const actions = catalog && plugin && plugins.canChange ? pluginActions(catalog, plugin) : [];
  const perform = (action: PluginAction) => {
    if (!catalog || !plugin) return;
    void plugins.perform(action, catalog, plugin, () => {
      // Files installed by hand are listed nowhere once they are gone.
      if (action === "uninstall" && !plugin.available && navigation.isFocused())
        navigation.goBack();
    });
  };
  const isPending = (action: PluginAction) =>
    plugin ? pending === pluginActionKey(action, plugin) : false;
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: title ?? m(msg("Plugin")) }} />
      <SettingsPage lazy>
        <RestartingSection key="restarting" environmentId={environmentId} label={label} />
        {!catalog || !plugin ? (
          <Note key="missing">
            {catalog
              ? m(
                  msg`This plugin isn't installed on ${{ environment: label }}, and none of its sources list it.`,
                )
              : (plugins.error ?? m(msg("Loading…")))}
          </Note>
        ) : (
          <>
            <Note key="description">{plugin.description}</Note>
            <Note key="facts">
              {[
                ...(plugin.publisher ? [m(msg`By ${{ publisher: plugin.publisher }}`)] : []),
                ...pluginOrigin(catalog, plugin),
                label,
              ].join(" · ")}
            </Note>
            {pluginNotes(catalog, plugin, label).map((note) => {
              const text = m(note.text);
              return (
                <Note key={text} tone="danger">
                  {text}
                </Note>
              );
            })}
            {catalog.restartRequired ? (
              <RestartSection
                key="restart"
                environmentId={environmentId}
                label={label}
                disabled={pending !== null}
              />
            ) : null}
            {!plugins.canChange ? (
              <Note key="read-only">
                {m(
                  msg`You can see the plugins on ${{ environment: label }}, but this connection can't change them.`,
                )}
              </Note>
            ) : actions.length === 0 ? null : (
              <GroupedSection
                key="actions"
                separated
                footer={
                  plugin.installed
                    ? m(
                        msg(
                          "Change a plugin's models and sources in Settings → Plugins on web or desktop.",
                        ),
                      )
                    : m(
                        msg`The plugin starts after you restart T3 Code on ${{ environment: label }}.`,
                      )
                }
              >
                {plugin.installed ? (
                  <ToggleRow
                    key="enabled"
                    title={m(msg("Enabled"))}
                    value={plugin.installed.enabled}
                    disabled={pending !== null}
                    onChange={(enabled) => perform(enabled ? "enable" : "disable")}
                  />
                ) : null}
                {actions.includes("update") ? (
                  <ActionRow
                    key="update"
                    icon="arrow.down.circle"
                    title={m(msg`Update to ${{ version: plugin.available?.releaseId ?? "" }}`)}
                    busyTitle={m(msg("Updating…"))}
                    busy={isPending("update")}
                    spinner
                    disabled={pending !== null}
                    onPress={() => perform("update")}
                  />
                ) : null}
                {actions.includes("install") ? (
                  <ActionRow
                    key="install"
                    icon="arrow.down.circle"
                    title={m(msg({ context: "verb, installs a plugin" })`Install`)}
                    busyTitle={m(msg("Installing…"))}
                    busy={isPending("install")}
                    spinner
                    disabled={pending !== null}
                    onPress={() => perform("install")}
                  />
                ) : null}
                {actions.includes("uninstall") ? (
                  <ActionRow
                    key="uninstall"
                    icon="trash"
                    destructive
                    title={m(msg("Uninstall"))}
                    busy={isPending("uninstall")}
                    spinner
                    disabled={pending !== null}
                    onPress={() => perform("uninstall")}
                  />
                ) : null}
              </GroupedSection>
            )}
          </>
        )}
        {pluginId === EXTERNAL_HISTORY_PLUGIN_ID ? (
          // Outside the listing, so it can be turned off when the listing can't be read.
          <ExternalHistoryPermission key="history" environmentId={environmentId} />
        ) : null}
        {plugin?.installed ? (
          <PluginOptions key="options" environmentId={environmentId} plugin={plugin} />
        ) : null}
      </SettingsPage>
    </View>
  );
}
