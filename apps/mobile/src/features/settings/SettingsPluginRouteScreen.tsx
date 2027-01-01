import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { findCatalogPlugin, pluginFacts } from "@t3tools/client-runtime/pluginCatalog";
import {
  accountRequestDisclosure,
  type PluginAction,
  pluginActionKey,
  pluginActions,
  pluginCodeSearch,
  pluginNotes,
} from "@t3tools/client-runtime/pluginCatalog/actions";
import { pluginHostSetting } from "@t3tools/client-runtime/pluginCatalog/screens";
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
import { ExternalHistoryPermission } from "../external-history/ExternalHistoryRouteScreen";
import { PluginIcon } from "./components/PluginIcon";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { RestartingSection, RestartSection } from "./PluginCatalogSettings";
import { EnvironmentEvaluationSettings } from "./ModelEvaluationSettings";
import { NativeInputAccess } from "./NativeInputAccess";
import { PluginAccounts } from "./PluginAccounts";
import { PluginComposerParts } from "./PluginComposerParts";
import { PluginModelUse } from "./PluginGenerationSettings";
import { PluginModelRoles } from "./PluginModelRoles";
import { PluginOptions } from "./PluginOptions";
import { PluginToolApprovals } from "./PluginToolApprovals";
import { SkillsLibrarySettings } from "./SkillsLibrarySettings";
import { usePlugins } from "./plugins";
import { SettingsSectionViews } from "./components/SettingsSectionViews";
import { usePluginPlacesBody } from "./usePluginPlacesBody";
import { usePluginsStartupBody } from "./usePluginsStartupBody";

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
  const environment = useEnvironments().environments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const label = environment?.label ?? gt`Environment`;
  const serverConfig = environment?.serverConfig ?? null;
  const target = environment && serverConfig ? { ...environment, serverConfig } : null;
  const plugins = usePlugins(environmentId, label);
  const { catalog, pending } = plugins;
  const startup = usePluginsStartupBody(environmentId, catalog, route.params.pluginId);
  const places = usePluginPlacesBody(environmentId, route.params.pluginId);
  const plugin = catalog && findCatalogPlugin(catalog, route.params.pluginId, route.params.source);
  const hostSetting = plugin && pluginHostSetting(serverConfig, plugin);
  // Keeps the title while the page slides away after Uninstall.
  const [title, setTitle] = useState(plugin?.title);
  if (plugin && plugin.title !== title) setTitle(plugin.title);
  const actions = catalog && plugin && plugins.canChange ? pluginActions(catalog, plugin) : [];
  const code = catalog && plugin ? pluginCodeSearch(catalog, plugin) : null;
  const perform = (action: PluginAction) => {
    if (!catalog || !plugin) return;
    void plugins.perform(action, catalog, plugin).then((done) => {
      // Files installed by hand are listed nowhere once they are gone.
      if (done && action === "uninstall" && !plugin.available && navigation.isFocused())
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
            <View className="flex-row items-start gap-4 px-2">
              <PluginIcon plugin={plugin} size={64} />
              <View className="min-w-0 flex-1 gap-1.5">
                <Text className="text-base text-foreground">{plugin.description}</Text>
                <Text selectable className="text-sm text-foreground-muted">
                  {[
                    ...(plugin.publisher ? [gt`By ${{ publisher: plugin.publisher }}`] : []),
                    pluginFacts(catalog, plugin, label),
                  ].join("\n")}
                </Text>
              </View>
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
            {plugin.accountRequest ? (
              <Notice
                tone="warning"
                icon="exclamationmark.triangle"
                message={accountRequestDisclosure(plugin.accountRequest, label)
                  .map((line) => m(line.text))
                  .join("\n")}
              />
            ) : null}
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
                {...(!plugin.installed
                  ? {
                      footer: gt`The plugin starts after you restart T3 Code on ${{ environment: label }}.`,
                    }
                  : {})}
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
                {actions.includes("replaceFiles") ? (
                  <ListActionRow
                    icon="exclamationmark.triangle"
                    label={isPending("replaceFiles") ? gt`Updating…` : gt`Review`}
                    loading={isPending("replaceFiles")}
                    disabled={pending !== null}
                    onPress={() => perform("replaceFiles")}
                  />
                ) : null}
                {actions.includes("allowAccounts") ? (
                  <ListActionRow
                    icon="checkmark.circle"
                    label={gt`Allow accounts`}
                    loading={isPending("allowAccounts")}
                    disabled={pending !== null}
                    onPress={() => perform("allowAccounts")}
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
              </SettingsSection>
            )}
            <SettingsSectionViews
              sectionId="plugins-startup"
              environmentId={environmentId}
              body={startup}
            />
            {code ? (
              <SettingsSectionViews sectionId="plugin-intelligence" environmentId={environmentId}>
                <SettingsSection
                  title={gt`Project intelligence`}
                  footer={
                    code.overridden
                      ? gt`An environment variable controls this setting.`
                      : gt`Changes apply to all projects after restart. If this plugin is disabled, the features you select here will be unavailable.`
                  }
                >
                  <SettingsSwitchRow
                    label={gt`Code search in drafts and threads`}
                    value={code.selected}
                    disabled={!plugins.canChange || pending !== null || code.disabled}
                    onValueChange={(selected) =>
                      perform(selected ? "selectCodeSearch" : "clearCodeSearch")
                    }
                  />
                </SettingsSection>
              </SettingsSectionViews>
            ) : null}
            {plugin.installed ? (
              <>
                {target ? <PluginModelUse environment={target} pluginId={plugin.pluginId} /> : null}
                <PluginModelRoles
                  key={`${environmentId}:${plugin.pluginId}`}
                  environmentId={environmentId}
                  label={label}
                  pluginId={plugin.pluginId}
                />
                {hostSetting === "externalHistory" ? (
                  <ExternalHistoryPermission environmentId={environmentId} />
                ) : null}
                {hostSetting === "skillsLibrary" && target ? (
                  <SettingsSection>
                    <SkillsLibrarySettings environment={target} />
                  </SettingsSection>
                ) : null}
                {hostSetting === "modelEvaluations" ? (
                  <EnvironmentEvaluationSettings
                    environmentId={environmentId}
                    label={label}
                    scopedProjectId={null}
                    projectSelected={false}
                  />
                ) : null}
                <PluginOptions environmentId={environmentId} plugin={plugin} />
                {/* Sections web shows on a plugin's page that have no native control here. */}
                {plugin.nativeInput ? (
                  <NativeInputAccess
                    environmentId={environmentId}
                    label={label}
                    pluginId={plugin.pluginId}
                    title={plugin.title}
                    plugin={plugin.installed.enabled ? "enabled" : "disabled"}
                  />
                ) : null}
                {plugin.kind === "provider" ? (
                  <PluginAccounts
                    environmentId={environmentId}
                    plugin={plugin}
                    restartRequired={catalog.restartRequired}
                  />
                ) : null}
                <PluginComposerParts
                  environmentId={environmentId}
                  plugin={plugin}
                  plugins={plugins}
                />
                <SettingsSectionViews
                  sectionId="plugin-places"
                  environmentId={environmentId}
                  body={plugin.installed.enabled ? places : null}
                />
                {plugin.kind === "feature" ? (
                  <PluginToolApprovals environmentId={environmentId} pluginId={plugin.pluginId} />
                ) : null}
              </>
            ) : null}
            {actions.includes("uninstall") ? (
              <SettingsSection>
                <ListActionRow
                  icon="trash"
                  tone="danger"
                  label={gt`Uninstall`}
                  loading={isPending("uninstall")}
                  disabled={pending !== null}
                  onPress={() => perform("uninstall")}
                />
              </SettingsSection>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
