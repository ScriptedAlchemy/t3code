import { useAtomValue } from "@effect/atom-react";
import { findCatalogPlugin, pluginFacts } from "@t3tools/client-runtime/pluginCatalog";
import {
  accountRequestDisclosure,
  type PluginAction,
  pluginActionKey,
  pluginActions,
  pluginCodeSearch,
  pluginNotes,
} from "@t3tools/client-runtime/pluginCatalog/actions";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ActionRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { NativeInputAccess } from "./NativeInputAccess.tsx";
import { PluginAccounts } from "./PluginAccounts.tsx";
import { PluginComposerParts } from "./PluginComposerParts.tsx";
import { PluginIcon } from "./PluginIcon.tsx";
import { usePlugins } from "./plugins.ts";
import { PluginModelUse } from "./PluginGenerationSettings.tsx";
import { PluginModelRoles } from "./PluginModelRoles.tsx";
import { PluginOptions } from "./PluginOptions.tsx";
import { PluginToolApprovals } from "./PluginToolApprovals.tsx";
import { RestartingSection, RestartSection } from "./PluginsScreen.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";
import { usePluginPlacesBody } from "./usePluginPlacesBody.ts";
import { usePluginsStartupBody } from "./usePluginsStartupBody.ts";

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
  const startup = usePluginsStartupBody(environmentId, catalog, pluginId);
  const places = usePluginPlacesBody(environmentId, pluginId);
  const theme = useTheme();
  const plugin = catalog && findCatalogPlugin(catalog, pluginId, source);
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
            <View
              key="summary"
              layout={{ flexDirection: "row", alignItems: "flex-start", gap: 16 }}
            >
              <PluginIcon plugin={plugin} size={64} />
              <View layout={{ flex: 1, gap: 6 }}>
                <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
                  {plugin.description}
                </Text>
                <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                  {[
                    ...(plugin.publisher ? [m(msg`By ${{ publisher: plugin.publisher }}`)] : []),
                    pluginFacts(catalog, plugin, label),
                  ].join("\n")}
                </Text>
              </View>
            </View>
            {pluginNotes(catalog, plugin, label).map((note) => {
              const text = m(note.text);
              return (
                <Note key={text} tone={note.tone}>
                  {text}
                </Note>
              );
            })}
            {plugin.accountRequest ? (
              <Note key="account-request" tone="warning">
                {accountRequestDisclosure(plugin.accountRequest, label)
                  .map((line) => m(line.text))
                  .join("\n")}
              </Note>
            ) : null}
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
                {...(!plugin.installed
                  ? {
                      footer: m(
                        msg`The plugin starts after you restart T3 Code on ${{ environment: label }}.`,
                      ),
                    }
                  : {})}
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
                {actions.includes("replaceFiles") ? (
                  <ActionRow
                    key="replace-files"
                    icon="exclamationmark.triangle"
                    title={m(msg("Review"))}
                    busyTitle={m(msg("Updating…"))}
                    busy={isPending("replaceFiles")}
                    spinner
                    disabled={pending !== null}
                    onPress={() => perform("replaceFiles")}
                  />
                ) : null}
                {actions.includes("allowAccounts") ? (
                  <ActionRow
                    key="allow-accounts"
                    icon="checkmark.circle"
                    title={m(msg("Allow accounts"))}
                    busy={isPending("allowAccounts")}
                    spinner
                    disabled={pending !== null}
                    onPress={() => perform("allowAccounts")}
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
              </GroupedSection>
            )}
            <SettingsSectionViews
              key="startup"
              sectionId="plugins-startup"
              environmentId={environmentId}
              body={startup}
            />
            {code ? (
              <SettingsSectionViews
                key="intelligence"
                sectionId="plugin-intelligence"
                environmentId={environmentId}
              >
                <GroupedSection
                  title={m(msg("Project intelligence"))}
                  footer={
                    code.overridden
                      ? m(msg("An environment variable controls this setting."))
                      : m(
                          msg(
                            "Changes apply to all projects after restart. If this plugin is disabled, the features you select here will be unavailable.",
                          ),
                        )
                  }
                >
                  <ToggleRow
                    title={m(msg("Code search in drafts and threads"))}
                    value={code.selected}
                    disabled={!plugins.canChange || pending !== null || code.disabled}
                    onChange={(selected) =>
                      perform(selected ? "selectCodeSearch" : "clearCodeSearch")
                    }
                  />
                </GroupedSection>
              </SettingsSectionViews>
            ) : null}
            {plugin.installed ? (
              <PluginModelUse
                key="model-use"
                environmentId={environmentId}
                pluginId={plugin.pluginId}
              />
            ) : null}
            {plugin.installed ? (
              <PluginModelRoles
                key="model-roles"
                environmentId={environmentId}
                pluginId={plugin.pluginId}
              />
            ) : null}
            {plugin.installed ? (
              <>
                <PluginOptions key="options" environmentId={environmentId} plugin={plugin} />
                {plugin.nativeInput ? (
                  <NativeInputAccess
                    key="native-input-access"
                    environmentId={environmentId}
                    label={label}
                    pluginId={plugin.pluginId}
                    title={plugin.title}
                    plugin={plugin.installed.enabled ? "enabled" : "disabled"}
                  />
                ) : null}
                {plugin.kind === "provider" ? (
                  <PluginAccounts
                    key="plugin-accounts"
                    environmentId={environmentId}
                    plugin={plugin}
                    restartRequired={catalog.restartRequired}
                  />
                ) : null}
                <PluginComposerParts
                  key="plugin-composer-editor"
                  environmentId={environmentId}
                  plugin={plugin}
                  plugins={plugins}
                />
                <SettingsSectionViews
                  key="plugin-places"
                  sectionId="plugin-places"
                  environmentId={environmentId}
                  body={plugin.installed.enabled ? places : null}
                />
                {plugin.kind === "feature" ? (
                  <PluginToolApprovals
                    key="plugin-tool-approvals"
                    environmentId={environmentId}
                    pluginId={plugin.pluginId}
                  />
                ) : null}
              </>
            ) : null}
            {actions.includes("uninstall") ? (
              <GroupedSection key="remove">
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
              </GroupedSection>
            ) : null}
          </>
        )}
      </SettingsPage>
    </View>
  );
}
