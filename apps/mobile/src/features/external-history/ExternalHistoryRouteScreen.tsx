import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  EXTERNAL_HISTORY_PLUGIN_ID,
  externalHistoryLock,
  externalHistoryPluginNotice,
  externalHistoryUpdateNotice,
  saveExternalHistory,
} from "@t3tools/client-runtime/externalHistory";
import { externalHistoryNeedsUpdate } from "@t3tools/client-runtime/pluginCatalog/screens";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";

/** The plugin draws the search. The host only keeps the permission that every read needs. */
export function ExternalHistoryRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string }>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { selectOnly } = useSettingsEnvironmentFilter();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const environment = useEnvironments().environments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const config = environment?.serverConfig;
  const installed = config?.environment.capabilities.externalHistory === 1;
  return (
    <SettingsScreen title={m(msg("External history"))}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4 pb-9"
      >
        {!config ? (
          <Text className="px-2 text-base text-foreground-muted">{gt`Loading…`}</Text>
        ) : installed ? (
          <>
            <ExternalHistoryPermission environmentId={environmentId} />
            <SettingsSection>
              <SettingsRow
                icon="puzzlepiece.extension"
                label={gt`Open the plugin on ${{ environment: environment.label }}`}
                {...(externalHistoryNeedsUpdate(config)
                  ? { value: m(externalHistoryUpdateNotice) }
                  : {})}
                valuePosition="below"
                onPress={() =>
                  navigation.navigate("SettingsPlugin", {
                    environmentId,
                    pluginId: EXTERNAL_HISTORY_PLUGIN_ID,
                  })
                }
              />
            </SettingsSection>
          </>
        ) : (
          <SettingsSection footer={m(externalHistoryPluginNotice)}>
            <SettingsRow
              icon="puzzlepiece.extension"
              label={gt`Plugins`}
              value={environment.label}
              onPress={() => {
                selectOnly(environmentId);
                navigation.navigate("SettingsPlugins");
              }}
            />
          </SettingsSection>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

/** Every read needs this permission, which the host keeps. The plugin's own page shows it too. */
/** The environment's settings and this connection's access as they are now, for a save. */
const readExternalHistoryAccess = (environmentId: EnvironmentId) => ({
  config: appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
  canWrite:
    readEnvironmentScope(environmentId, AuthSettingsWriteScope) &&
    appAtomRegistry.get(serverEnvironment.updateSettings.permissionAtom(environmentId)),
});

export function ExternalHistoryPermission(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const m = useMessages();
  const config = useEnvironments().environments.find(
    (entry) => entry.environmentId === environmentId,
  )?.serverConfig;
  const enabled = config?.settings.externalHistory.enabled === true;
  const allowed = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope) && allowed;
  const lock = externalHistoryLock({ config, canWrite });
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const save = async (next: boolean) => {
    if (pending) return;
    const sending = saveExternalHistory(
      () => readExternalHistoryAccess(environmentId),
      next,
      (patch) => update({ environmentId, input: { patch } }),
    );
    if (sending === null) return;
    setPending(true);
    setError(undefined);
    const result = await sending;
    setPending(false);
    if (result._tag === "Failure") setError(String(squashAtomCommandFailure(result)));
  };
  return (
    <SettingsSection
      problem={error}
      footer={
        lock === null
          ? m(
              msg(
                "Makes these sources available to this environment's connected clients and agents with thread access. Source files stay in their existing locations.",
              ),
            )
          : m(lock)
      }
    >
      <SettingsSwitchRow
        label={m(msg("Allow external history search"))}
        value={enabled}
        disabled={pending || lock !== null}
        onValueChange={(next) => void save(next)}
      />
    </SettingsSection>
  );
}
