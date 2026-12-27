import { StackActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import {
  pluginHostSurface,
  type PluginScreen,
  submittedScreenParameters,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginScreenItem,
  PluginScreenParameters,
  PluginScreenView,
} from "@t3tools/contracts/pluginScreens";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { pluginScreenView } from "../../state/pluginScreens";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

type ScreenParams = {
  readonly environmentId: string;
  readonly pluginId: string;
  readonly screenId: string;
  readonly projectId?: string;
  readonly parameters?: PluginScreenParameters;
};

/** A screen a plugin declares, drawn from the data its server part returns. */
export function SettingsPluginScreenRouteScreen({ route }: StaticScreenProps<ScreenParams>) {
  const { pluginId, screenId } = route.params;
  const gt = useGT();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const screen = pluginHostSurface(config, pluginId).screens.find(
    ({ localId }) => localId === screenId,
  );
  if (screen)
    return <ScreenBody params={route.params} environmentId={environmentId} screen={screen} />;
  return (
    <SettingsScreen title={gt`Plugin`}>
      <Text className="p-5 text-base text-foreground-muted">
        {gt`This screen isn't available. Check that the plugin is running.`}
      </Text>
    </SettingsScreen>
  );
}

function ScreenBody(props: {
  readonly params: ScreenParams;
  readonly environmentId: EnvironmentId;
  readonly screen: PluginScreen;
}) {
  const { params, environmentId, screen } = props;
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [parameters, setParameters] = useState<PluginScreenParameters>(params.parameters ?? {});
  const [inputs, setInputs] = useState<PluginScreenParameters>({});
  const query = useEnvironmentQuery(
    pluginScreenView({
      environmentId,
      input: {
        screen: {
          localId: screen.localId,
          operationId: screen.operationId,
          scope: screen.scope,
          source: screen.source,
        },
        projectId: params.projectId ? ProjectId.make(params.projectId) : null,
        parameters,
      },
    }),
  );
  // The last answer stays up while the next one loads.
  const [view, setView] = useState<PluginScreenView | null>(null);
  if (query.data && query.data !== view) {
    setView(query.data);
    setInputs({});
  }
  const submit = (shown: PluginScreenView, fixed: PluginScreenParameters | undefined) => {
    Keyboard.dismiss();
    const next = submittedScreenParameters(shown, inputs, fixed);
    if (JSON.stringify(next) === JSON.stringify(parameters)) query.refresh();
    else setParameters(next);
  };
  const item = (shown: PluginScreenView, entry: PluginScreenItem, index: number) => {
    switch (entry.kind) {
      case "text":
        return (
          <Text
            key={index}
            selectable
            className={cn(
              "px-4 py-3 text-base text-foreground",
              entry.tone === "muted" && "text-foreground-muted",
              entry.tone === "danger" && "text-danger-foreground",
            )}
          >
            {entry.text}
          </Text>
        );
      case "link":
        return (
          <SettingsRow
            key={index}
            icon="doc.text"
            label={entry.label}
            value={entry.detail}
            valuePosition="below"
            onPress={() =>
              navigation.dispatch(
                StackActions.push("SettingsPluginScreen", {
                  environmentId,
                  pluginId: params.pluginId,
                  screenId: entry.screenId,
                  ...(params.projectId ? { projectId: params.projectId } : {}),
                  ...(entry.parameters ? { parameters: entry.parameters } : {}),
                }),
              )
            }
          />
        );
      case "text-input": {
        const value = inputs[entry.id] ?? entry.value;
        return (
          <ListInputRow
            key={entry.id}
            label={entry.label}
            placeholder={entry.placeholder}
            value={typeof value === "string" ? value : ""}
            returnKeyType="done"
            onChangeText={(text) => setInputs((current) => ({ ...current, [entry.id]: text }))}
          />
        );
      }
      case "toggle":
        return (
          <SettingsSwitchRow
            key={entry.id}
            label={entry.label}
            subtitle={entry.detail}
            value={(inputs[entry.id] ?? entry.value) === true}
            onValueChange={(value) => setInputs((current) => ({ ...current, [entry.id]: value }))}
          />
        );
      case "choice": {
        const value = inputs[entry.id] ?? entry.value;
        return (
          <SettingsSelectRow
            key={entry.id}
            label={entry.label}
            value={entry.options.find((option) => option.value === value)?.label ?? ""}
            actions={entry.options.map((option) => ({ id: option.value, title: option.label }))}
            onSelect={(id) => setInputs((current) => ({ ...current, [entry.id]: id }))}
          />
        );
      }
      case "submit":
        return (
          <ListActionRow
            key={index}
            icon="arrow.right"
            label={entry.label}
            loading={query.isPending}
            onPress={() => submit(shown, entry.parameters)}
          />
        );
    }
  };
  return (
    <SettingsScreen title={view?.title ?? screen.title}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {query.error ? (
          <>
            <Notice tone="danger" icon="exclamationmark.triangle" message={query.error} />
            <SettingsSection>
              <ListActionRow icon="arrow.clockwise" label={gt`Try again`} onPress={query.refresh} />
            </SettingsSection>
          </>
        ) : null}
        {view === null ? (
          query.error ? null : (
            <Text className="px-2 text-base text-foreground-muted">{gt`Loading…`}</Text>
          )
        ) : (
          view.sections.map((section, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- A new answer replaces every section; none moves.
            <SettingsSection key={index} separated title={section.title} footer={section.footer}>
              {section.items.map((entry, position) => item(view, entry, position))}
            </SettingsSection>
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
