import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { EXTERNAL_HISTORY_PLUGIN_ID } from "@t3tools/client-runtime/externalHistory";
import { findCatalogPlugin, pluginOrigin } from "@t3tools/client-runtime/pluginCatalog";
import {
  type PluginAction,
  pluginActions,
  pluginNotes,
} from "@t3tools/client-runtime/pluginCatalog/actions";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { RestartingSection, RestartSection } from "./PluginCatalogSettings";
import { ExternalHistoryPermission, PluginOptions } from "./PluginOptions";
import { pluginActionKey, usePlugins } from "./plugins";

/** One plugin on one environment. */
export function SettingsPluginRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: string;
  readonly pluginId: string;
  /** The registry of this listing, when two list the same plugin. */
  readonly source?: string;
}>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const label =
    useEnvironments().environments.find((entry) => entry.environmentId === environmentId)?.label ??
    gt`Environment`;
  const plugins = usePlugins(environmentId, label);
  const { catalog, pending } = plugins;
  const plugin = catalog && findCatalogPlugin(catalog, route.params.pluginId, route.params.source);
  // Keeps the title while the page slides away after Uninstall.
  const [title, setTitle] = useState(plugin?.title);
  if (plugin && plugin.title !== title) setTitle(plugin.title);
  const actions = catalog && plugin && plugins.canChange ? pluginActions(catalog, plugin) : [];
  const perform = (action: PluginAction) => {
    if (!catalog || !plugin) return;
    plugins.perform(action, catalog, plugin, () => {
      // Files installed by hand are listed nowhere once they are gone.
      if (action === "uninstall" && !plugin.available && navigation.isFocused())
        navigation.goBack();
    });
  };
  const isPending = (action: PluginAction) =>
    plugin ? pending === pluginActionKey(action, plugin) : false;
  return (
    <SettingsScreen title={title ?? gt`Plugin`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <RestartingSection environmentId={environmentId} label={label} />
        {!catalog || !plugin ? (
          <Text className="px-2 text-base text-foreground-muted">
            {catalog
              ? gt`This plugin isn't installed on ${{ environment: label }}, and none of its sources list it.`
              : (plugins.error ?? gt`Loading…`)}
          </Text>
        ) : (
          <>
            <View className="gap-1.5 px-2">
              <Text className="text-base text-foreground">{plugin.description}</Text>
              <Text selectable className="text-sm text-foreground-muted">
                {[
                  ...(plugin.publisher ? [gt`By ${{ publisher: plugin.publisher }}`] : []),
                  ...pluginOrigin(catalog, plugin),
                  label,
                ].join(" · ")}
              </Text>
            </View>
            {pluginNotes(catalog, plugin, label).map((note) => {
              const text = m(note.text);
              return (
                <Notice
                  key={text}
                  tone={note.tone}
                  icon="exclamationmark.triangle"
                  message={text}
                />
              );
            })}
            {catalog.restartRequired ? (
              <RestartSection
                environmentId={environmentId}
                label={label}
                disabled={pending !== null}
              />
            ) : null}
            {!plugins.canChange ? (
              <Text className="px-2 text-sm text-foreground-muted">
                {gt`You can see the plugins on ${{ environment: label }}, but this connection can't change them.`}
              </Text>
            ) : actions.length === 0 ? null : (
              <SettingsSection
                separated
                footer={
                  plugin.installed
                    ? gt`Change a plugin's models and sources in Settings → Plugins on web or desktop.`
                    : gt`The plugin starts after you restart T3 Code on ${{ environment: label }}.`
                }
              >
                {plugin.installed ? (
                  <SettingsSwitchRow
                    icon="puzzlepiece.extension"
                    label={gt`Enabled`}
                    value={plugin.installed.enabled}
                    disabled={pending !== null}
                    onValueChange={(enabled) => perform(enabled ? "enable" : "disable")}
                  />
                ) : null}
                {actions.includes("update") ? (
                  <ListActionRow
                    icon="arrow.down.circle"
                    label={
                      isPending("update")
                        ? gt`Updating…`
                        : gt`Update to ${{ version: plugin.available?.releaseId ?? "" }}`
                    }
                    loading={isPending("update")}
                    disabled={pending !== null}
                    onPress={() => perform("update")}
                  />
                ) : null}
                {actions.includes("install") ? (
                  <ListActionRow
                    icon="arrow.down.circle"
                    label={
                      isPending("install")
                        ? gt`Installing…`
                        : gt({ context: "verb, installs a plugin" })`Install`
                    }
                    loading={isPending("install")}
                    disabled={pending !== null}
                    onPress={() => perform("install")}
                  />
                ) : null}
                {actions.includes("uninstall") ? (
                  <ListActionRow
                    icon="trash"
                    tone="danger"
                    label={gt`Uninstall`}
                    loading={isPending("uninstall")}
                    disabled={pending !== null}
                    onPress={() => perform("uninstall")}
                  />
                ) : null}
              </SettingsSection>
            )}
          </>
        )}
        {route.params.pluginId === EXTERNAL_HISTORY_PLUGIN_ID ? (
          // Outside the listing, so it can be turned off when the listing can't be read.
          <ExternalHistoryPermission environmentId={environmentId} />
        ) : null}
        {plugin?.installed ? <PluginOptions environmentId={environmentId} plugin={plugin} /> : null}
      </ScrollView>
    </SettingsScreen>
  );
}

/** Where links to the search that used to be built in now lead. They name only the environment. */
export function SettingsExternalHistoryRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string }>) {
  return (
    <SettingsPluginRouteScreen
      route={{
        params: { environmentId: route.params.environmentId, pluginId: EXTERNAL_HISTORY_PLUGIN_ID },
      }}
    />
  );
}
