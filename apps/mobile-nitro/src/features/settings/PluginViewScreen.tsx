import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  EXTERNAL_HISTORY_PLUGIN_ID,
  externalHistoryNeedsPlugin,
  externalHistoryPluginNotice,
  externalHistoryUpdateNotice,
} from "@t3tools/client-runtime/externalHistory";
import { pluginScreenQuery } from "@t3tools/client-runtime/pluginCatalog/screenRequest";
import {
  externalHistoryNeedsUpdate,
  currentPluginScreenTarget,
  linkedPluginScreen,
  pluginRequestThread,
  pluginScreenReleaseKey,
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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  PluginScreenItem,
  PluginScreenParameters,
  PluginScreenView,
} from "@t3tools/contracts/pluginScreens";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes, SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { pluginScreenChange, pluginScreenView } from "../../state/pluginScreens.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { confirmAlert, revealFocusedInput } from "../../ui/uikit.ts";
import {
  opensWorld,
  type ScreenWorld,
  useRoutedScreen,
  useScreenWorld,
  type WorldRoute,
} from "../plugins/useScreenWorld.tsx";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import { PluginPresentedRow } from "./PluginPresentedRow.tsx";
import { SelectRow } from "./PluginSelectRow.tsx";
import { PluginVisual } from "./PluginVisual.tsx";

const threadShell = (environmentId: EnvironmentId, threadId: ThreadId) =>
  appAtomRegistry.get(environmentThreadShells.threadShellAtom({ environmentId, threadId }));

const NOT_READING = Atom.make(AsyncResult.initial<PluginScreenView, never>());

/** apps/mobile's SettingsPluginScreen: a screen a plugin declares, drawn from its server's data. */
export function PluginViewScreen() {
  const m = useMessages();
  const params = useRoute().params as SettingsRoutes["PluginView"];
  const { environmentId } = params;
  const navigation = useNavigation<StackNavigationProp<Pick<SettingsRoutes, "Plugin">>>();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { shown, condition, text } = useRoutedScreen(params);
  if (shown) {
    const { screen } = shown;
    const body = { params, screen, providers: shown.config.providers };
    // An open screen can be asked for again from another environment's thread.
    return opensWorld(screen, params) ? (
      <WorldScreenBody
        key={JSON.stringify([environmentId, pluginScreenReleaseKey(screen)])}
        {...body}
        route={params}
        config={shown.config}
      />
    ) : (
      <ScreenBody key={JSON.stringify([environmentId, pluginScreenAccessKey(screen)])} {...body} />
    );
  }
  const updated =
    condition === "updated" && params.releaseId !== undefined
      ? currentPluginScreenTarget(config, params)
      : undefined;
  // Saved history links open here directly, also on a server that can't show the search.
  const isHistory = params.pluginId === EXTERNAL_HISTORY_PLUGIN_ID;
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: m(msg("Plugin")) }} />
      <SettingsPage>
        <Note>
          {isHistory && externalHistoryNeedsUpdate(config)
            ? m(externalHistoryUpdateNotice)
            : isHistory && externalHistoryNeedsPlugin(config)
              ? m(externalHistoryPluginNotice)
              : (text ?? m(msg("This screen isn't available. Check that the plugin is running.")))}
        </Note>
        {updated ? (
          <GroupedSection>
            <ActionRow
              icon="arrow.clockwise"
              title={m(msg("Reload"))}
              onPress={() => navigation.setParams(updated)}
            />
          </GroupedSection>
        ) : text !== null && condition === "off" ? (
          <GroupedSection>
            <ActionRow
              icon="puzzlepiece.extension"
              title={m(msg("Plugins"))}
              onPress={() =>
                navigation.navigate("Plugin", { environmentId, pluginId: params.pluginId })
              }
            />
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </View>
  );
}

/** A line of the page itself, level with its section titles. */
function ScreenNote(props: { readonly children: string; readonly tone?: "danger" }) {
  const theme = useTheme();
  const size = useTextRoles();
  const inset = Platform.OS === "android" ? 16 : rem(0.5);
  return (
    <Text
      fontSize={size("footnote")}
      color={props.tone === "danger" ? theme.danger : theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: inset, paddingRight: inset }}
    >
      {props.children}
    </Text>
  );
}

/** What went wrong, then the way to try again, in the order apps/mobile has them. */
function RetrySection(props: {
  readonly title?: string;
  readonly problem: string;
  readonly busy?: boolean;
  readonly onRetry: () => void;
}) {
  const m = useMessages();
  return (
    <GroupedSection separated {...(props.title === undefined ? {} : { title: props.title })}>
      <TextBlock tone="danger" lines={[props.problem]} />
      <ActionRow
        icon="arrow.clockwise"
        title={m(msg("Try again"))}
        busy={props.busy === true}
        onPress={props.onRetry}
      />
    </GroupedSection>
  );
}

interface ScreenBodyProps {
  readonly params: SettingsRoutes["PluginView"];
  readonly screen: PluginScreen;
  readonly providers: ReadonlyArray<ServerProvider>;
}

/** The screen's list over its live view. */
function WorldScreenBody({
  route,
  config,
  ...props
}: ScreenBodyProps & { readonly route: WorldRoute; readonly config: ServerConfig }) {
  const world = useScreenWorld({ route, screen: props.screen, config });
  return <ScreenBody {...props} world={world} />;
}

function ScreenBody(props: ScreenBodyProps & { readonly world?: ScreenWorld }) {
  const { params, screen, world } = props;
  const m = useMessages();
  const locale = useLocale();
  const navigation =
    useNavigation<StackNavigationProp<Pick<DetailRoutes, "PluginView" | "Thread">>>();
  const [parameters, setParameters] = useState<PluginScreenParameters>(params.parameters ?? {});
  const [inputs, setInputs] = useState<PluginScreenParameters>({});
  const [stopped, setStopped] = useState(false);
  // Leaving the query ends its read.
  const atom = stopped
    ? NOT_READING
    : pluginScreenView({
        environmentId: params.environmentId,
        // The live view stands in for the isolated visual.
        input: pluginScreenQuery(
          screen,
          params.projectId ?? null,
          parameters,
          locale,
          world ? undefined : true,
        ),
      });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const data = AsyncResult.getOrElse(result, () => null);
  // The last answer stays up while the next one loads. Its inputs are uncontrolled, so each answer
  // gets new ones, unless it asks to correct the text they already show.
  const [answered, setAnswered] = useState<
    PluginScreenAnswer & { readonly answer: number; readonly correction: boolean }
  >();
  if (data && data !== answered?.view) {
    // While it reads on, the user can already type the next search.
    const typing = answered?.view.continues !== undefined;
    const correction =
      !typing &&
      answered !== undefined &&
      pluginScreenAsksForCorrection(answered.view, inputs, data);
    setAnswered({
      view: data,
      parameters,
      locale,
      answer: (answered?.answer ?? 0) + (typing || correction ? 0 : 1),
      correction,
    });
    if (!typing) setInputs({});
  }
  const recordKey = pluginScreenRecordKey(
    params.environmentId,
    screen,
    params.projectId ?? null,
    parameters,
  );
  const currentRecord = useRef<string | null>(null);
  // Native confirmations and replies can arrive after the route changes.
  useLayoutEffect(() => {
    currentRecord.current = recordKey;
    return () => {
      currentRecord.current = null;
    };
  }, [recordKey]);
  const canChange = useAtomValue(pluginScreenChange.permissionAtom(params.environmentId));
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<PluginScreenOutcome | null>(null);
  /** The section whose button ran the last command. */
  const [ranIn, setRanIn] = useState<number | null>(null);
  const run = async (change: PluginScreenChange, section: number | null = null) => {
    if (change.recordKey !== currentRecord.current) return;
    world?.turn("listUsed");
    setRunning(true);
    const settled = await runAtomCommand(
      appAtomRegistry,
      pluginScreenChange,
      { environmentId: params.environmentId, input: change },
      { reportFailure: false },
    );
    setRunning(false);
    if (settled._tag === "Failure") return;
    const completed = settlePluginScreenNavigation(
      change,
      settled.value,
      currentRecord.current,
      navigation,
    );
    if (!completed) return;
    setOutcome(completed);
    setRanIn(section);
    if (completed.status === "failed") return;
    // New inputs even when the plugin answers as before, since these keep what was typed.
    setAnswered((current) => current && { ...current, answer: current.answer + 1 });
    setInputs({});
  };
  const failure = outcome?.status === "failed" ? outcome : null;
  const correction = answered?.correction === true ? answered : null;
  // What went wrong is shown above the field to correct, and pushes it down.
  useEffect(() => {
    if (failure !== null || correction !== null) revealFocusedInput();
  }, [failure, correction]);
  const unanswered = useAtomValue(pluginScreenChange.unansweredAtom(recordKey));
  // A screen that closes itself reads again on the way out, when what it showed may be gone.
  const closing = outcome?.status === "done" && outcome.close === true;
  const problem =
    !closing && result._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(result.cause), m) ??
        m(msg("The environment request failed.")))
      : null;
  const view =
    answered && problem !== null ? pluginScreenBesideError(screen, answered.view) : answered?.view;
  const shown = answered && view ? { view, answer: answered.answer } : undefined;
  const reading = pluginScreenReading(screen, {
    parameters,
    locale,
    answer: answered ?? null,
    pending: result.waiting,
    stopped,
    failed: result._tag === "Failure",
  });
  const connection = Option.getOrNull(
    useAtomValue(environmentSession.preparedConnectionValueAtom(params.environmentId)),
  );
  const [prefersList, setPrefersList] = useState(false);
  // Only the list can show a problem or a change to try again.
  const visual =
    world === undefined &&
    connection !== null &&
    screen.source.webInventory !== undefined &&
    problem === null &&
    unanswered === null
      ? shown?.view.visual
      : undefined;
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const visible = focused && foreground && !prefersList && visual !== undefined;
  useEffect(() => {
    if (visible && result._tag === "Success" && !result.waiting)
      return scheduleVisualRefresh(refresh);
  }, [visible, result, refresh]);
  const submit = (view: PluginScreenView, fixed: PluginScreenParameters | undefined) => {
    world?.turn("listUsed");
    const next = submittedScreenParameters(view, inputs, fixed);
    if (JSON.stringify(next) !== JSON.stringify(parameters)) setParameters(next);
    else if (!stopped) refresh();
    setStopped(false);
  };
  const change = (id: string, value: string | boolean) => {
    world?.turn("listUsed");
    setInputs((current) => ({ ...current, [id]: value }));
  };
  const failureNote =
    failure === null ? null : (
      <ScreenNote key="failure" tone="danger">
        {errorDisplayMessage(failure, m) ?? failure.message}
      </ScreenNote>
    );
  // Beside the fields it is about, so both fit above the keyboard.
  const failedSection =
    failure !== null && unanswered === null && ranIn !== null && shown?.view.sections[ranIn]
      ? ranIn
      : null;
  const item = (
    view: PluginScreenView,
    entry: PluginScreenItem,
    index: number,
    section: number,
  ) => {
    switch (entry.kind) {
      case "text":
        return entry.presentation ? (
          <PluginPresentedRow
            key={index}
            title={entry.text}
            tone={entry.tone}
            detail={entry.presentation.detail}
            presentation={entry.presentation}
          />
        ) : (
          <TextBlock
            key={index}
            lines={[entry.text]}
            {...(entry.tone === "danger" ? { tone: "danger" as const } : {})}
          />
        );
      case "link": {
        const open = () => {
          world?.turn("listUsed");
          const asking = pluginRequestThread(
            params,
            entry,
            (threadId) => threadShell(params.environmentId, threadId)?.projectId ?? null,
          );
          if (asking === null)
            return navigation.push("PluginView", linkedPluginScreen(params, screen, entry));
          const title = threadShell(asking.environmentId, asking.threadId)?.title ?? "";
          navigation.push("Thread", { ...asking, title, subtitle: "" });
        };
        return entry.presentation ? (
          <PluginPresentedRow
            key={index}
            title={entry.label}
            detail={entry.detail ?? entry.presentation.detail}
            presentation={entry.presentation}
            fallbackIcon="doc.text"
            onPress={open}
          />
        ) : (
          <GroupedRow
            key={index}
            icon="doc.text"
            title={entry.label}
            {...(entry.detail === undefined ? {} : { subtitle: entry.detail })}
            chevron
            onPress={open}
          />
        );
      }
      case "text-input":
        return (
          <FieldRow
            key={entry.id}
            label={entry.label}
            {...(entry.placeholder === undefined ? {} : { placeholder: entry.placeholder })}
            // The list draws the field again after it was scrolled away.
            defaultValue={String(inputs[entry.id] ?? entry.value)}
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
      case "choice": {
        const models = pluginScreenModelOptions(entry);
        const options = models?.map(({ value, label, instanceId, model }) => {
          const provider = props.providers.find((candidate) => candidate.instanceId === instanceId);
          if (!provider) return { value, label };
          const name = provider.models.find((candidate) => candidate.slug === model)?.name ?? model;
          return { value, label: `${resolveProviderInstanceDisplayName(provider)} · ${name}` };
        });
        return (
          <SelectRow
            key={entry.id}
            label={entry.label}
            selected={String(inputs[entry.id] ?? entry.value)}
            options={options ?? entry.options}
            placeholder={
              models ? entry.options.find((option) => option.value === "")?.label : undefined
            }
            onSelect={(value) => change(entry.id, value)}
          />
        );
      }
      case "submit":
        return (
          <ActionRow
            key={index}
            icon="arrow.right"
            title={entry.label}
            busyTitle={entry.label}
            // While it reads on, another search can take over.
            busy={result.waiting && view.continues === undefined}
            spinner
            onPress={() => submit(view, entry.parameters)}
          />
        );
      case "command": {
        const change = pluginScreenChangeOf(
          screen,
          params.projectId ?? null,
          entry,
          submittedScreenParameters(view, inputs, entry.parameters),
          recordKey,
        );
        const confirm = change?.command.confirm;
        const press = async () => {
          if (!change) return;
          if (
            !confirm ||
            (await confirmAlert({
              title: confirm.title,
              message: pluginScreenConfirmationText(entry, confirm),
              confirmTitle: confirm.button,
              destructive: confirm.destructive === true,
            }))
          )
            await run(change, section);
        };
        return (
          <ActionRow
            key={index}
            icon={confirm?.destructive ? "trash" : "checkmark"}
            title={entry.label}
            busyTitle={entry.label}
            busy={running}
            spinner
            disabled={!canChange || !change}
            destructive={confirm?.destructive === true}
            onPress={() => void press()}
          />
        );
      }
    }
  };
  // A failed world gives way to a list the user may have left scrolled, so the notice must be seen.
  const unseen = world !== undefined && world.problem !== null && !world.listInUse;
  const [reveal, setReveal] = useState<{ readonly key: string } | null>(null);
  if (unseen !== (reveal !== null)) setReveal(unseen ? { key: "world-problem" } : null);
  const listAction = {
    id: "list",
    title: m(msg({ context: "menu section, pull requests or issues" })`List`),
    systemImage: "list.bullet",
  };
  const actions =
    world?.offered != null
      ? {
          items: [
            world.offered === "list"
              ? listAction
              : {
                  id: "world",
                  title: m(msg({ context: "the 3D view of a plugin" })`World`),
                  systemImage: "globe",
                },
          ],
          onSelect: (id: string) => world.turn(id === "list" ? "chooseList" : "chooseWorld"),
        }
      : visual !== undefined
        ? {
            items: [
              prefersList
                ? {
                    id: "view",
                    title: m(msg({ context: "menu section, display options" })`View`),
                    systemImage: "globe",
                  }
                : listAction,
            ],
            onSelect: (id: string) => setPrefersList(id === "list"),
          }
        : undefined;
  const list = (
    <SettingsPage
      lazy
      scrollTo={reveal}
      {...(world && { onScrolled: () => world.turn("listUsed") })}
    >
      {world?.loading ? (
        <ScreenNote key="world-loading">{m(msg`Loading ${{ name: screen.title }}…`)}</ScreenNote>
      ) : world?.problem ? (
        world.canRetry ? (
          <RetrySection
            key="world-problem"
            problem={world.problem}
            onRetry={() => world.turn("retry")}
          />
        ) : (
          <ScreenNote key="world-problem">{world.problem}</ScreenNote>
        )
      ) : null}
      {unanswered !== null ? (
        <RetrySection
          key="unanswered"
          title={unanswered.change.title}
          problem={m(unansweredChangeText)}
          busy={running}
          onRetry={() => void run(unanswered.change)}
        />
      ) : outcome === null ? null : outcome.status === "done" ? (
        <ScreenNote key="outcome">{outcome.message ?? m(msg("Saved."))}</ScreenNote>
      ) : failedSection === null ? (
        failureNote
      ) : null}
      {problem === null ? null : <RetrySection key="problem" problem={problem} onRetry={refresh} />}
      {shown === undefined ? (
        problem === null && !stopped ? (
          <ScreenNote key="loading">{m(msg("Loading…"))}</ScreenNote>
        ) : null
      ) : (
        shown.view.sections.flatMap((section, index) => [
          index === failedSection ? failureNote : null,
          <GroupedSection
            // oxlint-disable-next-line react/no-array-index-key -- A new answer replaces every section; none moves.
            key={`${shown.answer}:${index}`}
            separated
            {...(section.title === undefined ? {} : { title: section.title })}
            {...(section.footer === undefined ? {} : { footer: section.footer })}
          >
            {section.items.map((entry, position) => item(shown.view, entry, position, index))}
          </GroupedSection>,
        ])
      )}
      {reading ? (
        <GroupedSection key="reading">
          <ActionRow
            icon={reading.action === "stop" ? "stop.fill" : "play.fill"}
            title={reading.action === "stop" ? m(msg("Stop")) : m(msg("Resume"))}
            onPress={() => {
              if (reading.action === "resume") setParameters(reading.from);
              setStopped(reading.action === "stop");
            }}
          />
        </GroupedSection>
      ) : null}
      {shown && !canChange && pluginScreenHasCommands(shown.view) ? (
        <ScreenNote key="read-only">
          {m(msg("This connection can't make changes with this plugin."))}
        </ScreenNote>
      ) : null}
    </SettingsPage>
  );
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: shown?.view.title ?? screen.title }}
        {...(actions && { actions })}
      />
      {visual !== undefined && connection !== null && !prefersList ? (
        <PluginVisual
          key={visual.sha256}
          httpBaseUrl={connection.httpBaseUrl}
          screen={screen}
          visual={visual}
          onFailed={() => setPrefersList(true)}
        />
      ) : world ? (
        <View layout={{ flex: 1 }}>
          {world.layer}
          {/* Kept laid out under a shown world, so the list comes back where the user left it. */}
          <View
            layout={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
            style={{ opacity: world.shown === "list" ? 1 : 0 }}
            isUserInteractionEnabled={world.shown === "list"}
          >
            {list}
          </View>
        </View>
      ) : (
        list
      )}
    </View>
  );
}
