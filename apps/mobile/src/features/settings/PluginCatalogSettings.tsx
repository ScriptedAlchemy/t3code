import { useNavigation } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { pluginLists } from "@t3tools/client-runtime/pluginCatalog";
import {
  pluginActionKey,
  pluginRollbackKinds,
  pluginRow,
  pluginSourceChanges,
} from "@t3tools/client-runtime/pluginCatalog/actions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, type TextInputInstance, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { SearchField } from "../../components/ui/SearchField";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { PluginIcon } from "./components/PluginIcon";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { usePlugins, useServerRestart } from "./plugins";
import { pushSettingsPage } from "./settings-navigation";
import type { SettingsTarget } from "./settings-environment-filter";
import { usePluginsStartupBody } from "./usePluginsStartupBody";
import { SettingsSectionViews } from "./components/SettingsSectionViews";

/** Each selected environment's plugins. A plugin's page holds what can be done with it. */
export function PluginCatalogSettings(props: { readonly targets: readonly SettingsTarget[] }) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const named = environments.length > 1;
  return (
    <>
      {environments.map(({ environmentId, label }) => (
        // A restarting environment is disconnected, so it is not among the targets.
        <RestartingSection key={environmentId} environmentId={environmentId} label={label} />
      ))}
      {props.targets.map(({ environmentId, label, serverConfig }) =>
        serverConfig.environment.capabilities.pluginCatalog === true ? (
          <EnvironmentPlugins
            key={environmentId}
            environmentId={environmentId}
            label={label}
            named={named}
          />
        ) : (
          <Text key={environmentId} className="px-2 text-sm text-foreground-muted">
            {gt`Update T3 Code on ${{ environment: label }} to manage its plugins here.`}
          </Text>
        ),
      )}
    </>
  );
}

export function RestartingSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const restarting = useAtomValue(serverEnvironment.restartingAtom(props.environmentId));
  if (!restarting) return null;
  return (
    <SettingsSection footer={gt`This page reconnects by itself.`}>
      <ListActionRow
        icon="arrow.clockwise"
        label={gt`Restarting T3 Code on ${{ environment: props.label }}…`}
        loading
        onPress={() => {}}
      />
    </SettingsSection>
  );
}

/** Plugin changes wait for a restart. A server nothing starts again has no button for it. */
export function RestartSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const restart = useServerRestart(props.environmentId, props.label);
  const label = gt`Restart T3 Code on ${{ environment: props.label }} to finish`;
  if (!restart.available)
    return <Text className="px-2 text-sm text-foreground-muted">{label}</Text>;
  return (
    <SettingsSection>
      <ListRowLayout
        icon="arrow.clockwise"
        label={label}
        description={gt`Plugin changes start after the restart. Restarting stops running agents.`}
        accessory={
          <View>
            <Button
              size="compact"
              tone="primary"
              label={gt({ context: "verb, restarts the server" })`Restart`}
              disabled={props.disabled}
              onPress={restart.ask}
            />
          </View>
        }
      />
    </SettingsSection>
  );
}

function EnvironmentPlugins(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly named: boolean;
}) {
  const { environmentId, label, named } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const plugins = usePlugins(environmentId, label);
  const { catalog, pending } = plugins;
  const startup = usePluginsStartupBody(environmentId, catalog);
  const [query, setQuery] = useState("");
  const searchRef = useRef<TextInputInstance | null>(null);
  const installedTitle = named ? gt`Installed on ${{ environment: label }}` : gt`Installed`;
  if (!catalog) {
    return (
      <SettingsSectionViews sectionId="plugins" environmentId={environmentId}>
        <SettingsSection title={installedTitle} problem={plugins.error ?? undefined}>
          <ListActionRow
            icon="arrow.clockwise"
            label={plugins.error === null ? gt`Loading plugins…` : gt`Try again`}
            loading={plugins.isLoading}
            onPress={plugins.retry}
          />
        </SettingsSection>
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
      <ListRow
        key={`${plugin.registryId ?? ""}:${plugin.pluginId}`}
        image={<PluginIcon plugin={plugin} size={40} />}
        label={plugin.title}
        {...(danger ? { problem: m(text) } : { description: m(text) })}
        lines={2}
        action={
          action && {
            tone: action === "update" ? "primary" : "secondary",
            label:
              action === "update"
                ? working
                  ? gt`Updating…`
                  : gt`Update`
                : working
                  ? gt`Installing…`
                  : gt({ context: "verb, installs a plugin" })`Install`,
            loading: working,
            disabled: pending !== null,
            onPress: () => void plugins.perform(action, catalog, plugin),
          }
        }
        onPress={() =>
          pushSettingsPage(navigation, "SettingsPlugin", {
            environmentId,
            pluginId: plugin.pluginId,
            ...(plugin.registryId === undefined ? {} : { source: plugin.registryId }),
          })
        }
      />
    );
  };
  return (
    <>
      {catalog.restartRequired ? (
        <RestartSection environmentId={environmentId} label={label} disabled={pending !== null} />
      ) : null}
      <View className="flex-row px-1">
        <SearchField
          inputRef={searchRef}
          accessibilityLabel={gt`Search plugins`}
          clearAccessibilityLabel={gt`Clear plugin search`}
          placeholder={gt`Search plugins`}
          value={query}
          onChangeText={setQuery}
        />
      </View>
      <SettingsSectionViews sectionId="plugins" environmentId={environmentId}>
        <SettingsSection
          separated
          title={installedTitle}
          trailing={
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: pending !== null, busy: pending === "refresh" }}
              disabled={pending !== null}
              onPress={plugins.checkForUpdates}
              style={{ minHeight: 44 }}
              className="justify-center px-2 active:opacity-70"
            >
              <Text
                textRole="footnote"
                className={
                  pending === null
                    ? "font-t3-medium text-primary-text"
                    : "font-t3-medium text-foreground-muted"
                }
              >
                {pending === "refresh" ? gt`Checking for updates…` : gt`Check for updates`}
              </Text>
            </Pressable>
          }
        >
          {installed.length === 0 ? (
            <Text className="px-4 py-3 text-base text-foreground-muted">
              {gt`No plugins installed.`}
            </Text>
          ) : (
            installed.map(row)
          )}
        </SettingsSection>
      </SettingsSectionViews>
      {available.length === 0 && failing.length === 0 ? null : (
        <SettingsSectionViews sectionId="plugins-available" environmentId={environmentId}>
          <SettingsSection
            separated
            title={
              named
                ? gt`Available for ${{ environment: label }}`
                : gt({ context: "plugins you can install" })`Available`
            }
            problem={
              failing.length === 0
                ? undefined
                : gt`Some plugins may be missing because T3 Code couldn't read all of ${{ sources: failing.map(({ name }) => name).join(", ") }}.`
            }
          >
            {available.map(row)}
          </SettingsSection>
        </SettingsSectionViews>
      )}
      {searching && available.length === 0 && installed.length === 0 ? (
        <Text className="px-2 text-sm text-foreground-muted">{gt`No plugins match your search.`}</Text>
      ) : null}
      {searching || rollbackKinds.length === 0 ? null : (
        <SettingsSection separated>
          {rollbackKinds.map((kind) => (
            <ListActionRow
              key={kind}
              icon="arrow.uturn.backward"
              label={
                kind === "provider" ? gt`Roll back provider plugins` : gt`Roll back app plugins`
              }
              loading={pending === `rollback:${kind}`}
              disabled={pending !== null}
              onPress={() => void plugins.rollback(catalog, kind)}
            />
          ))}
        </SettingsSection>
      )}
      <SettingsSectionViews
        sectionId="plugins-startup"
        environmentId={environmentId}
        body={startup}
      />
      {searching ? null : (
        <SettingsSectionViews sectionId="plugin-sources" environmentId={environmentId}>
          <SettingsSection
            separated
            title={named ? gt`Sources for ${{ environment: label }}` : gt`Sources`}
            footer={gt`Where ${{ environment: label }} finds plugins and updates.`}
          >
            {catalog.registries.map((registry) => {
              const changes = pluginSourceChanges(registry);
              const source =
                registry.official || !registry.url
                  ? registry.name
                  : `${registry.name} · ${registry.url}`;
              return (
                <View key={registry.id}>
                  <SettingsSwitchRow
                    label={registry.name}
                    subtitle={
                      registry.enabled && registry.problem
                        ? registry.problem
                        : registry.url || gt`Set outside T3 Code`
                    }
                    value={registry.enabled}
                    disabled={!plugins.canChange || !changes.toggle || pending !== null}
                    onValueChange={(enabled) => void plugins.setSourceEnabled(registry, enabled)}
                  />
                  {plugins.canChange && changes.remove ? (
                    <ListActionRow
                      icon="trash"
                      tone="danger"
                      label={gt`Remove ${{ name: source }}`}
                      loading={pending === `source:${registry.id}`}
                      disabled={pending !== null}
                      onPress={() => void plugins.removeSource(catalog, registry)}
                    />
                  ) : null}
                </View>
              );
            })}
            {plugins.canChange ? (
              <ListActionRow
                icon="plus"
                label={gt`Add source`}
                loading={
                  pending === "previewRegistry" || pending === "addRegistry" || pending === "addUrl"
                }
                disabled={pending !== null}
                onPress={() => void plugins.addSource(catalog)}
              />
            ) : null}
          </SettingsSection>
        </SettingsSectionViews>
      )}
    </>
  );
}
