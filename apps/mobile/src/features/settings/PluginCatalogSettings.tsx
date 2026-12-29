import { useNavigation } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { pluginLists } from "@t3tools/client-runtime/pluginCatalog";
import { pluginStatus } from "@t3tools/client-runtime/pluginCatalog/actions";
import { secretApprovalPluginDownNotice } from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { useGT, useMessages } from "gt-react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Notice } from "../../components/ui/Notice";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { usePlugins, useServerRestart } from "./plugins";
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
    <SettingsSection
      footer={gt`Plugin changes start after the restart. Restarting stops running agents.`}
    >
      <ListActionRow
        icon="arrow.clockwise"
        label={label}
        disabled={props.disabled}
        onPress={restart.ask}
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
    const status = pluginStatus(plugin);
    return (
      <SettingsRow
        key={`${plugin.registryId ?? ""}:${plugin.pluginId}`}
        icon={plugin.kind === "provider" ? "person.crop.circle" : "puzzlepiece.extension"}
        label={plugin.title}
        value={status === null ? plugin.installed?.releaseId : m(status.text)}
        valuePosition="below"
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
      <SettingsSection separated title={installedTitle}>
        {installed.length === 0 ? (
          <Text className="px-4 py-3 text-base text-foreground-muted">
            {gt`No plugins installed.`}
          </Text>
        ) : (
          installed.map(row)
        )}
        <ListActionRow
          icon="arrow.clockwise"
          label={pending === "refresh" ? gt`Checking for updates…` : gt`Check for updates`}
          loading={pending === "refresh"}
          disabled={pending !== null}
          onPress={plugins.checkForUpdates}
        />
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
