import { useNavigation } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { pluginLists } from "@t3tools/client-runtime/pluginCatalog";
import { pluginRow } from "@t3tools/client-runtime/pluginCatalog/actions";
import { secretApprovalPluginDownNotice } from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Notice } from "../../components/ui/Notice";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { PluginIcon } from "./components/PluginIcon";
import { SettingsSection } from "./components/SettingsSection";
import { pluginActionKey, usePlugins, useServerRestart } from "./plugins";
import { pushSettingsPage } from "./settings-navigation";
import type { SettingsTarget } from "./settings-environment-filter";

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
  const approvalPluginDown = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.secretApprovalPluginDown === true,
  );
  const installedTitle = named ? gt`Installed on ${{ environment: label }}` : gt`Installed`;
  if (!catalog) {
    return (
      <SettingsSection title={installedTitle} problem={plugins.error ?? undefined}>
        <ListActionRow
          icon="arrow.clockwise"
          label={plugins.error === null ? gt`Loading plugins…` : gt`Try again`}
          loading={plugins.isLoading}
          onPress={plugins.retry}
        />
      </SettingsSection>
    );
  }
  const { installed, available } = pluginLists(catalog, "");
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
            onPress: () => plugins.perform(action, catalog, plugin),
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
      {approvalPluginDown ? (
        <Notice tone="warning" message={m(secretApprovalPluginDownNotice)} />
      ) : null}
      <SettingsSection
        separated
        title={installedTitle}
        trailing={
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: pending !== null, busy: pending === "refresh" }}
            disabled={pending !== null}
            onPress={plugins.checkForUpdates}
            hitSlop={14}
            className="px-2 active:opacity-70"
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
      {available.length === 0 && failing.length === 0 ? null : (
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
      )}
    </>
  );
}
