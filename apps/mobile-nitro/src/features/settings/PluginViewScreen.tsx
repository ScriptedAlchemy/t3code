import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  pluginHostSurface,
  type PluginScreen,
  submittedScreenParameters,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type {
  PluginScreenItem,
  PluginScreenParameters,
  PluginScreenView,
} from "@t3tools/contracts/pluginScreens";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { pluginScreenView } from "../../state/pluginScreens.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import { SelectRow } from "./PluginSelectRow.tsx";

/** apps/mobile's SettingsPluginScreen: a screen a plugin declares, drawn from its server's data. */
export function PluginViewScreen() {
  const m = useMessages();
  const params = useRoute().params as SettingsRoutes["PluginView"];
  const config = useAtomValue(serverEnvironment.configValueAtom(params.environmentId));
  const screen = pluginHostSurface(config, params.pluginId).screens.find(
    ({ localId }) => localId === params.screenId,
  );
  if (screen) return <ScreenBody params={params} screen={screen} />;
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: m(msg("Plugin")) }} />
      <SettingsPage>
        <Note>{m(msg("This screen isn't available. Check that the plugin is running."))}</Note>
      </SettingsPage>
    </View>
  );
}

function ScreenBody(props: {
  readonly params: SettingsRoutes["PluginView"];
  readonly screen: PluginScreen;
}) {
  const { params, screen } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const [parameters, setParameters] = useState<PluginScreenParameters>(params.parameters ?? {});
  const [inputs, setInputs] = useState<PluginScreenParameters>({});
  const atom = pluginScreenView({
    environmentId: params.environmentId,
    input: {
      screen: {
        localId: screen.localId,
        operationId: screen.operationId,
        scope: screen.scope,
        source: screen.source,
      },
      projectId: params.projectId ?? null,
      parameters,
    },
  });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const data = AsyncResult.getOrElse(result, () => null);
  // The last answer stays up while the next one loads. Its inputs are uncontrolled, so each answer
  // gets new ones.
  const [shown, setShown] = useState<{
    readonly view: PluginScreenView;
    readonly answer: number;
  }>();
  if (data && data !== shown?.view) {
    setShown({ view: data, answer: (shown?.answer ?? 0) + 1 });
    setInputs({});
  }
  const problem =
    result._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(result.cause), m) ??
        m(msg("The environment request failed.")))
      : null;
  const submit = (view: PluginScreenView, fixed: PluginScreenParameters | undefined) => {
    const next = submittedScreenParameters(view, inputs, fixed);
    if (JSON.stringify(next) === JSON.stringify(parameters)) refresh();
    else setParameters(next);
  };
  const change = (id: string, value: string | boolean) =>
    setInputs((current) => ({ ...current, [id]: value }));
  const item = (view: PluginScreenView, entry: PluginScreenItem, index: number) => {
    switch (entry.kind) {
      case "text":
        return (
          <TextBlock
            key={index}
            lines={[entry.text]}
            {...(entry.tone === "danger" ? { tone: "danger" as const } : {})}
          />
        );
      case "link":
        return (
          <GroupedRow
            key={index}
            icon="doc.text"
            title={entry.label}
            {...(entry.detail === undefined ? {} : { subtitle: entry.detail })}
            chevron
            onPress={() =>
              navigation.push("PluginView", {
                environmentId: params.environmentId,
                pluginId: params.pluginId,
                screenId: entry.screenId,
                ...(params.projectId ? { projectId: params.projectId } : {}),
                ...(entry.parameters ? { parameters: entry.parameters } : {}),
              })
            }
          />
        );
      case "text-input":
        return (
          <FieldRow
            key={entry.id}
            label={entry.label}
            {...(entry.placeholder === undefined ? {} : { placeholder: entry.placeholder })}
            defaultValue={entry.value}
            onChange={(text) => change(entry.id, text)}
          />
        );
      case "toggle":
        return (
          <ToggleRow
            key={entry.id}
            title={entry.label}
            {...(entry.detail === undefined ? {} : { description: entry.detail })}
            value={(inputs[entry.id] ?? entry.value) === true}
            onChange={(value) => change(entry.id, value)}
          />
        );
      case "choice":
        return (
          <SelectRow
            key={entry.id}
            label={entry.label}
            selected={String(inputs[entry.id] ?? entry.value)}
            options={entry.options}
            onSelect={(value) => change(entry.id, value)}
          />
        );
      case "submit":
        return (
          <ActionRow
            key={index}
            icon="arrow.right"
            title={entry.label}
            busyTitle={entry.label}
            busy={result.waiting}
            spinner
            onPress={() => submit(view, entry.parameters)}
          />
        );
    }
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: shown?.view.title ?? screen.title }} />
      <SettingsPage>
        {problem === null ? null : (
          <GroupedSection key="problem" problem={problem}>
            <ActionRow icon="arrow.clockwise" title={m(msg("Try again"))} onPress={refresh} />
          </GroupedSection>
        )}
        {shown === undefined ? (
          problem === null ? (
            <Note key="loading">{m(msg("Loading…"))}</Note>
          ) : null
        ) : (
          shown.view.sections.map((section, index) => (
            <GroupedSection
              // oxlint-disable-next-line react/no-array-index-key -- A new answer replaces every section; none moves.
              key={`${shown.answer}:${index}`}
              separated
              {...(section.title === undefined ? {} : { title: section.title })}
              {...(section.footer === undefined ? {} : { footer: section.footer })}
            >
              {section.items.map((entry, position) => item(shown.view, entry, position))}
            </GroupedSection>
          ))
        )}
      </SettingsPage>
    </View>
  );
}
