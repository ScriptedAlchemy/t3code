import {
  StackActions,
  type StaticScreenProps,
  useIsFocused,
  useNavigation,
} from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { pluginScreenQuery } from "@t3tools/client-runtime/pluginCatalog/screenRequest";
import {
  currentPluginScreenTarget,
  linkedPluginScreen,
  pluginRequestThread,
  pluginScreenReleaseKey,
  type PluginScreenRoute,
  pluginScreenAccessKey,
  type PluginScreenAnswer,
  pluginScreenAsksForCorrection,
  pluginScreenBesideError,
  pluginScreenReading,
  pluginScreenRecordKey,
  scheduleVisualRefresh,
  type PluginScreen,
  type PluginScreenChange,
  pluginScreenChangeOf,
  pluginScreenConfirmationText,
  pluginScreenHasCommands,
  pluginScreenModelOptions,
  type PluginScreenOutcome,
  unansweredChangeText,
  settlePluginScreenNavigation,
  submittedScreenParameters,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { textGeneratorDisplayName } from "@t3tools/client-runtime/text-generators";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginScreenItem,
  PluginScreenParameters,
  PluginScreenView,
} from "@t3tools/contracts/pluginScreens";
import type { ServerConfig } from "@t3tools/contracts/server";
import { textGeneratorForSelection } from "@t3tools/contracts/settings";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Keyboard, type ScrollViewInstance, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { cn } from "../../lib/cn";
import { useAppForeground } from "../../lib/appState";
import { buildModelMenuActions, groupByProvider, type ModelOption } from "../../lib/modelOptions";
import { readThreadShell } from "../../state/entities";
import { pluginScreenChange, pluginScreenView } from "../../state/pluginScreens";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  opensWorld,
  type ScreenWorld,
  useRoutedScreen,
  useScreenWorld,
  type WorldRoute,
} from "../plugins/useScreenWorld";
import {
  PluginScreenPresentedLink,
  PluginScreenPresentedText,
} from "./components/PluginScreenPresentedRow";
import { PluginVisualWebView } from "./components/PluginVisualWebView";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

/** A screen a plugin declares, drawn from the data its server part returns. */
export function SettingsPluginScreenRouteScreen({ route }: StaticScreenProps<PluginScreenRoute>) {
  const { params } = route;
  const { environmentId } = params;
  const gt = useGT();
  const navigation = useNavigation();
  const current = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { shown, condition, text } = useRoutedScreen(params);
  if (shown) {
    const { screen, config } = shown;
    const body = { params, environmentId, config, screen };
    // An open screen can be asked for again from another environment's thread.
    return opensWorld(screen, params) ? (
      <WorldScreenBody
        key={JSON.stringify([environmentId, pluginScreenReleaseKey(screen)])}
        {...body}
        route={params}
      />
    ) : (
      <ScreenBody key={JSON.stringify([environmentId, pluginScreenAccessKey(screen)])} {...body} />
    );
  }
  const updated =
    condition === "updated" && params.releaseId !== undefined
      ? currentPluginScreenTarget(current, params)
      : undefined;
  return (
    <SettingsScreen title={gt`Plugin`}>
      <ScrollView contentInsetAdjustmentBehavior="automatic" className="flex-1">
        <Text className="p-5 text-base text-foreground-muted">
          {text ?? gt`This screen isn't available. Check that the plugin is running.`}
        </Text>
        {updated ? (
          <SettingsSection>
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Reload`}
              onPress={() =>
                navigation.dispatch(StackActions.replace("SettingsPluginScreen", updated))
              }
            />
          </SettingsSection>
        ) : text !== null && condition === "off" ? (
          <SettingsSection>
            <SettingsRow
              icon="puzzlepiece.extension"
              label={gt`Plugins`}
              onPress={() =>
                navigation.navigate("SettingsPlugin", { environmentId, pluginId: params.pluginId })
              }
            />
          </SettingsSection>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}

interface ScreenBodyProps {
  readonly params: PluginScreenRoute;
  readonly environmentId: EnvironmentId;
  readonly config: ServerConfig;
  readonly screen: PluginScreen;
}

/** The screen's list over its live view. */
function WorldScreenBody({ route, ...props }: ScreenBodyProps & { readonly route: WorldRoute }) {
  const world = useScreenWorld({ route, screen: props.screen, config: props.config });
  return <ScreenBody {...props} world={world} />;
}

function ScreenBody(props: ScreenBodyProps & { readonly world?: ScreenWorld }) {
  const { params, environmentId, config, screen, world } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const barOverlap = useBarOverlap();
  const [layout, setLayout] = useState<"visual" | "list">("visual");
  const [parameters, setParameters] = useState<PluginScreenParameters>(params.parameters ?? {});
  const [inputs, setInputs] = useState<PluginScreenParameters>({});
  const projectId = params.projectId ?? null;
  const [stopped, setStopped] = useState(false);
  // Leaving the query ends its read.
  const query = useEnvironmentQuery(
    stopped
      ? null
      : pluginScreenView({
          environmentId,
          // The live view stands in for the isolated visual.
          input: pluginScreenQuery(screen, projectId, parameters, locale, world ? undefined : true),
        }),
  );
  // The last answer stays up while the next one loads.
  const [answer, setAnswer] = useState<
    (PluginScreenAnswer & { readonly asksForCorrection: boolean }) | null
  >(null);
  if (query.data && query.data !== answer?.view) {
    setAnswer({
      view: query.data,
      parameters,
      locale,
      asksForCorrection:
        answer !== null && pluginScreenAsksForCorrection(answer.view, inputs, query.data),
    });
    // While it reads on, the user can already type the next search.
    if (answer?.view.continues === undefined) setInputs({});
  }
  const submittedField = useRef<ReturnType<typeof TextInput.State.currentlyFocusedInput>>(null);
  const asksForCorrection = answer?.asksForCorrection === true;
  // An answer equal to the last one keeps its data, so only the settled response tells it arrived.
  const settled = query.successResult;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Native focus returns to the submitted field once the answer that asks to correct it is on screen.
  useEffect(() => {
    if (settled === null) return;
    const field = submittedField.current;
    submittedField.current = null;
    if (asksForCorrection && navigation.isFocused() && !TextInput.State.currentlyFocusedInput())
      field?.focus();
  }, [settled, asksForCorrection, navigation]);
  const submit = (shown: PluginScreenView, fixed: PluginScreenParameters | undefined) => {
    submittedField.current = TextInput.State.currentlyFocusedInput();
    Keyboard.dismiss();
    const next = submittedScreenParameters(shown, inputs, fixed);
    if (JSON.stringify(next) !== JSON.stringify(parameters)) setParameters(next);
    else if (!stopped) query.refresh();
    setStopped(false);
  };
  const recordKey = pluginScreenRecordKey(environmentId, screen, projectId, parameters);
  const currentRecord = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Native confirmations and replies can arrive after the route changes.
  useLayoutEffect(() => {
    currentRecord.current = recordKey;
    return () => {
      currentRecord.current = null;
    };
  }, [currentRecord, recordKey]);
  const canChange = useAtomValue(pluginScreenChange.permissionAtom(environmentId));
  const runChange = useAtomCommand(pluginScreenChange, { reportFailure: false });
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<PluginScreenOutcome | null>(null);
  const run = async (change: PluginScreenChange) => {
    if (change.recordKey !== currentRecord.current) return;
    Keyboard.dismiss();
    setRunning(true);
    const result = await runChange({ environmentId, input: change });
    setRunning(false);
    if (result._tag === "Failure") return;
    const completed = settlePluginScreenNavigation(
      change,
      result.value,
      currentRecord.current,
      navigation,
    );
    if (!completed) return;
    setOutcome(completed);
    if (completed.status === "failed") return;
    setInputs({});
  };
  const unanswered = useAtomValue(pluginScreenChange.unansweredAtom(recordKey));
  // A screen that closes itself reads again on the way out, when what it showed may be gone.
  const problem = outcome?.status === "done" && outcome.close ? null : query.error;
  const last = answer?.view ?? null;
  const view = problem && last ? pluginScreenBesideError(screen, last) : last;
  // Without the installed web files there is no code to trust with the data.
  const visual =
    world || screen.source.webInventory === undefined || problem || unanswered
      ? undefined
      : view?.visual;
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const visible = focused && foreground && layout === "visual" && visual !== undefined;
  const { refresh } = query;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to the visible scene's latest server data.
  useEffect(() => {
    if (visible && settled) return scheduleVisualRefresh(refresh);
  }, [visible, settled, refresh]);
  const reading = pluginScreenReading(screen, {
    parameters,
    locale,
    answer,
    pending: query.isPending,
    stopped,
    failed: query.error !== null,
  });
  const item = (shown: PluginScreenView, entry: PluginScreenItem, index: number) => {
    switch (entry.kind) {
      case "text":
        if (entry.presentation)
          return (
            <PluginScreenPresentedText key={index} item={entry} presentation={entry.presentation} />
          );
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
      case "link": {
        const open = () => {
          const asking = pluginRequestThread(
            params,
            entry,
            (threadId) => readThreadShell({ environmentId, threadId })?.projectId ?? null,
          );
          navigation.dispatch(
            asking
              ? StackActions.push("Thread", asking)
              : StackActions.push(
                  "SettingsPluginScreen",
                  linkedPluginScreen(params, screen, entry),
                ),
          );
        };
        if (entry.presentation)
          return (
            <PluginScreenPresentedLink
              key={index}
              item={entry}
              presentation={entry.presentation}
              onPress={open}
            />
          );
        return (
          <SettingsRow
            key={index}
            icon="doc.text"
            label={entry.label}
            value={entry.detail}
            valuePosition="below"
            onPress={open}
          />
        );
      }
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
        const select = (id: string) => setInputs((current) => ({ ...current, [entry.id]: id }));
        const offered = pluginScreenModelOptions(entry);
        if (offered) {
          const selected = offered.find((option) => option.value === value) ?? null;
          const models = offered.map(({ instanceId, model, label, value }): ModelOption => {
            const generator = textGeneratorForSelection(config.settings, instanceId);
            const provider = config.providers.find((item) => item.instanceId === instanceId);
            return {
              key: value,
              slug: model,
              label,
              subtitle: "",
              providerKey: instanceId,
              providerLabel: generator
                ? textGeneratorDisplayName(generator, m)
                : provider
                  ? resolveProviderInstanceDisplayName(provider)
                  : instanceId,
              providerDriver: generator?.kind ?? provider?.driver ?? instanceId,
              isDefault: false,
              isLegacy: false,
              capabilities: null,
              selection: { instanceId, model },
            };
          });
          return (
            <SettingsSelectRow
              wrap
              key={entry.id}
              label={entry.label}
              value={
                selected?.label ?? entry.options.find((option) => option.value === "")?.label ?? ""
              }
              actions={buildModelMenuActions(groupByProvider(models), selected, m)}
              onSelect={(id) => {
                const choice = offered.find((option) => `model:${option.value}` === id);
                if (choice) select(choice.value);
              }}
            />
          );
        }
        return (
          <SettingsSelectRow
            wrap
            key={entry.id}
            label={entry.label}
            value={entry.options.find((option) => option.value === value)?.label ?? ""}
            actions={entry.options.map((option) => ({ id: option.value, title: option.label }))}
            onSelect={select}
          />
        );
      }
      case "submit":
        return (
          <ListActionRow
            key={index}
            icon="arrow.right"
            label={entry.label}
            // While it reads on, another search can take over.
            loading={query.isPending && shown.continues === undefined}
            onPress={() => submit(shown, entry.parameters)}
          />
        );
      case "command": {
        const change = pluginScreenChangeOf(
          screen,
          projectId,
          entry,
          submittedScreenParameters(shown, inputs, entry.parameters),
          recordKey,
        );
        const confirm = change?.command.confirm;
        return (
          <ListActionRow
            key={index}
            icon={confirm?.destructive ? "trash" : "checkmark"}
            tone={confirm?.destructive ? "danger" : "default"}
            label={entry.label}
            loading={running}
            disabled={!canChange || !change}
            onPress={() => {
              if (!change) return;
              if (!confirm) return void run(change);
              Dialog.confirm({
                title: confirm.title,
                message: pluginScreenConfirmationText(entry, confirm),
                confirmText: confirm.button,
                destructive: confirm.destructive === true,
                onConfirm: () => void run(change),
              });
            }}
          />
        );
      }
    }
  };
  const title = view?.title ?? screen.title;
  const scroll = useRef<ScrollViewInstance>(null);
  const failedUnseen = world !== undefined && world.problem !== null && !world.listInUse;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a failed world gives way to a list the user may have left scrolled, and the notice above it must be seen
  useLayoutEffect(() => {
    if (failedUnseen) scroll.current?.scrollTo({ y: -barOverlap, animated: false });
  }, [failedUnseen, barOverlap]);
  const layoutControl = visual ? (
    <SegmentedControl
      options={[
        { value: "visual", label: gt({ context: "menu section, display options" })`View` },
        { value: "list", label: gt({ context: "menu section, pull requests or issues" })`List` },
      ]}
      selected={layout}
      onSelect={setLayout}
      role="tab"
    />
  ) : null;
  const notices = (
    <>
      {world?.loading ? (
        <Text className="px-2 text-base text-foreground-muted">{gt`Loading ${{ name: screen.title }}…`}</Text>
      ) : world?.problem ? (
        <>
          <Notice icon="exclamationmark.triangle" message={world.problem} />
          {world.canRetry ? (
            <SettingsSection>
              <ListActionRow
                icon="arrow.clockwise"
                label={gt`Try again`}
                onPress={() => world.turn("retry")}
              />
            </SettingsSection>
          ) : null}
        </>
      ) : null}
      {unanswered ? (
        <>
          <Notice
            tone="danger"
            icon="exclamationmark.triangle"
            title={unanswered.change.title}
            message={m(unansweredChangeText)}
          />
          <SettingsSection>
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Try again`}
              loading={running}
              onPress={() => void run(unanswered.change)}
            />
          </SettingsSection>
        </>
      ) : outcome?.status === "failed" ? (
        <Notice
          tone="danger"
          icon="exclamationmark.triangle"
          message={errorDisplayMessage(outcome, m) ?? outcome.message}
        />
      ) : outcome ? (
        <Notice icon="checkmark" message={outcome.message ?? gt`Saved.`} />
      ) : null}
      {problem ? (
        <>
          <Notice tone="danger" icon="exclamationmark.triangle" message={problem} />
          <SettingsSection>
            <ListActionRow icon="arrow.clockwise" label={gt`Try again`} onPress={query.refresh} />
          </SettingsSection>
        </>
      ) : null}
    </>
  );
  if (visual && layout === "visual")
    return (
      <SettingsScreen title={title}>
        <View className="flex-1" style={{ paddingTop: barOverlap }}>
          <View className="gap-4 px-5 pb-3 pt-4">
            {layoutControl}
            {notices}
          </View>
          <PluginVisualWebView
            key={visual.sha256}
            environmentId={environmentId}
            screen={screen}
            visual={visual}
            label={title}
            onFail={() => setLayout("list")}
          />
        </View>
      </SettingsScreen>
    );
  const list = (
    <ScrollView
      ref={scroll}
      contentInsetAdjustmentBehavior="automatic"
      // UIKit otherwise stops at 0, which is under the bar.
      scrollToOverflowEnabled
      // The loading line leaves when the world has drawn, without moving the rows in use.
      maintainVisibleContentPosition={world?.listInUse ? { minIndexForVisible: 1 } : undefined}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      className="flex-1"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      {layoutControl}
      {notices}
      {view === null ? (
        problem || stopped ? null : (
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
      {reading ? (
        <SettingsSection>
          <ListActionRow
            icon={reading.action === "stop" ? "stop.fill" : "play.fill"}
            label={reading.action === "stop" ? gt`Stop` : gt`Resume`}
            onPress={() => {
              if (reading.action === "resume") setParameters(reading.from);
              setStopped(reading.action === "stop");
            }}
          />
        </SettingsSection>
      ) : null}
      {view && !canChange && pluginScreenHasCommands(view) ? (
        <Text className="px-2 text-sm text-foreground-muted">
          {gt`This connection can't make changes with this plugin.`}
        </Text>
      ) : null}
    </ScrollView>
  );
  if (!world) return <SettingsScreen title={title}>{list}</SettingsScreen>;
  const { shown, offered, turn } = world;
  return (
    <SettingsScreen
      title={title}
      actions={
        offered === null
          ? []
          : [
              offered === "world"
                ? {
                    accessibilityLabel: gt({ context: "the 3D view of a plugin" })`World`,
                    icon: "globe",
                    onPress: () => turn("chooseWorld"),
                  }
                : {
                    accessibilityLabel: gt({
                      context: "menu section, pull requests or issues",
                    })`List`,
                    icon: "list.bullet",
                    onPress: () => turn("chooseList"),
                  },
            ]
      }
    >
      <View className="flex-1">
        {world.layer}
        <View
          // The sheet's own color is translucent, and the world draws on under it.
          className="absolute inset-0 bg-screen"
          // Kept laid out under a shown world, so the list comes back where the user left it.
          style={{ opacity: shown === "list" ? 1 : 0 }}
          pointerEvents={shown === "list" ? "auto" : "none"}
          accessibilityElementsHidden={shown !== "list"}
          importantForAccessibility={shown === "list" ? "auto" : "no-hide-descendants"}
          onTouchStart={() => turn("listUsed")}
        >
          {list}
        </View>
      </View>
    </SettingsScreen>
  );
}
