import { useAtomValue } from "@effect/atom-react";
import {
  COMPOSER_CONTEXT_TIMEOUT_MS,
  type ContextCodecPin,
  contextCodecPins,
  contextWithReceipts,
  draftPluginRecords,
  pickPluginContext,
  planPluginContextSend,
  pluginContextReceipts,
  pluginContextRecordFromChoice,
  type PreparedSendContext,
  startContextWait,
} from "@t3tools/client-runtime/pluginRuntime/composerContext";
import { sheetMayOpen } from "@t3tools/client-runtime/pluginRuntime/commandRules";
import {
  mayCarryReceipts,
  pickStillCurrent,
  pinsStillLive,
} from "@t3tools/client-runtime/pluginRuntime/contextRules";
import type {
  ComposerContextAnswer,
  ComposerContextMount,
  PluginContextChoice,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationMessageContext,
  PluginContextRecord,
} from "@t3tools/contracts/composerContext";
import { msg } from "gt-i18n";
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import type { MenuItem } from "../../ui/NavigationBar.tsx";
import { alert, chooseOption, prompt } from "../../ui/uikit.ts";
import { PLUGIN_ICON } from "../settings/PluginIcon.tsx";
import { PluginRuntimeView } from "./PluginRuntimeView.tsx";
import { useFeatureBridge } from "./useFeatureBridge.ts";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions.ts";

type Scope = ComposerContextMount["scope"];
type Request = ComposerContextMount["request"];
type Context = OrchestrationMessageContext;

let runs = 0;

type CodecAction = { readonly codecId: string; readonly label: string };
/** Each environment's codec actions for one set of live codecs, read once per app session. */
const actionLists = new Map<string, ReadonlyArray<CodecAction>>();

/**
 * The installed composer context codecs for one thread composer, run as web's composer runs them:
 * headless in the plugin runtime, reading through the host's feature bridge. The native composer
 * keeps the draft and the send; this only prepares and builds the receipts a send carries, and
 * refuses whenever a release, permission or the thread changed while a codec read.
 */
export function usePluginContextCodecs(input: {
  readonly environmentId: EnvironmentId;
  /** Null without a project and thread: a codec reads a live thread or nothing. */
  readonly scope: Scope | null;
  /** The thread can take plugin context now: not archived, nothing waiting on the user. */
  readonly threadCurrent: () => boolean;
  readonly canEdit: boolean;
  /** Puts a picked record and its chip in the draft; false when the draft holds too many. */
  readonly insert: (record: PluginContextRecord) => boolean;
  /** The draft the composer shows now, or null once it closed; a pick checks it before inserting. */
  readonly draftKey: () => string | null;
}): {
  /** One menu item per admitted codec action, as web's composer offers them. */
  readonly items: ReadonlyArray<MenuItem>;
  /** The same actions by codec, for a plugin page that draws the composer's context controls. */
  readonly actions: ReadonlyArray<CodecAction>;
  /** Runs one codec action's pick, as its menu item does; false when it is not offered now. */
  readonly runAction: (codecId: string) => boolean;
  readonly runner: ReactNode;
  /**
   * The context a send carries: null when the draft has no plugin records, `refused` when any
   * record cannot be read again now, else the receipts in place of the draft's records.
   */
  readonly prepareSend: (
    prompt: string,
    context: Context | undefined,
  ) => Promise<PreparedSendContext<Context | undefined> | null | "refused">;
  readonly search: (
    codecId: string,
    query: string,
  ) => Promise<ReadonlyArray<PluginContextChoice> | null>;
  /** A picked choice as a new inline record, or null when it cannot be added now. */
  readonly select: (
    codecId: string,
    choice: PluginContextChoice,
  ) => Promise<PluginContextRecord | null>;
} {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(input.environmentId));
  const selection = usePluginRuntimeSelection(input.environmentId);
  const pins = contextCodecPins(config, input.environmentId, selection.contributions);
  const admitted = pins.filter(
    (pin, index) =>
      pins.findIndex(
        (other) => other.pluginId === pin.pluginId && other.releaseId === pin.releaseId,
      ) === index,
  );
  const bridge = useFeatureBridge(input.scope, admitted);
  // The bridge never offers commands, so whether this session may operate is read here, as web does.
  const canOperate = useEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope);
  const latest = useRef({
    pins,
    context: bridge.context,
    canOperate,
    status: selection.status,
    input,
  });
  // A codec's answer is checked against what applies when it lands, not when it was asked.
  useLayoutEffect(() => {
    latest.current = { pins, context: bridge.context, canOperate, status: selection.status, input };
  });
  const [running, setRunning] = useState<
    ReadonlyArray<{
      readonly key: number;
      readonly mount: ComposerContextMount;
      readonly wait: ReturnType<typeof startContextWait>;
    }>
  >([]);

  const live = (used: ReadonlyArray<ContextCodecPin>) => {
    const now = latest.current;
    return (
      now.status === "read" &&
      now.context !== undefined &&
      now.context.canRead &&
      now.canOperate &&
      now.input.scope !== null &&
      JSON.stringify(now.input.scope) === JSON.stringify(input.scope) &&
      now.input.threadCurrent() &&
      pinsStillLive(used, now.pins)
    );
  };

  const run = (request: Request): Promise<ComposerContextAnswer> => {
    const { scope } = input;
    if (scope === null || bridge.context === undefined)
      return Promise.resolve({ kind: "unavailable" });
    return new Promise((resolve) => {
      runs += 1;
      const key = runs;
      const wait = startContextWait((answer) => {
        clearTimeout(timer);
        setRunning((current) => current.filter((page) => page.key !== key));
        resolve(answer);
      });
      const timer = setTimeout(wait.timeOut, COMPOSER_CONTEXT_TIMEOUT_MS);
      const page = {
        key,
        wait,
        mount: {
          surface: "composer.context",
          scope,
          admitted: admitted.map(({ pluginId, releaseId }) => ({ pluginId, releaseId })),
          feature: bridge.context!,
          request,
        },
      } satisfies (typeof running)[number];
      setRunning((current) => [...current, page]);
    });
  };

  const prepareSend = async (prompt: string, context: Context | undefined) => {
    const records = draftPluginRecords(context);
    if (records.length === 0 || context === undefined) return null;
    const { scope } = input;
    // While the selection is still read, which codecs exist is unknown; web would not guess either.
    if (scope === null || selection.status !== "read" || !input.threadCurrent()) return "refused";
    const plan = planPluginContextSend(scope, prompt, records, pins);
    if (plan === null) return "refused";
    const used = plan.flatMap(({ pin }) => (pin === null ? [] : [pin]));
    const answer =
      used.length === 0
        ? ({ kind: "prepared", prepared: [] } as const)
        : await run({
            kind: "prepare",
            records: plan.flatMap(({ record, pin }) => (pin === null ? [] : [record])),
          });
    if (
      !mayCarryReceipts({
        answer: answer.kind === "prepared" ? "prepared" : "unavailable",
        live: live(used),
      }) ||
      answer.kind !== "prepared"
    )
      return "refused";
    const receipts = pluginContextReceipts(scope, plan, answer.prepared);
    if (receipts === null) return "refused";
    return { forContext: context, context: contextWithReceipts(context, plan, receipts) };
  };

  const pinOf = (codecId: string) => pins.find((pin) => pin.codecId === codecId);

  const listActions = async () => {
    const answer = await run({ kind: "actions" });
    return answer.kind === "actions" && live([]) ? answer.actions : null;
  };

  const search = async (codecId: string, query: string) => {
    const pin = pinOf(codecId);
    const trimmed = query.trim();
    if (!pin || !trimmed || trimmed.length > 256) return null;
    const answer = await run({ kind: "search", codecId, query: trimmed });
    return answer.kind === "choices" && live([pin]) ? answer.choices : null;
  };

  const select = async (codecId: string, choice: PluginContextChoice) => {
    const pin = pinOf(codecId);
    const { scope } = input;
    if (!pin || scope === null) return null;
    const answer = await run({ kind: "select", codecId, choice });
    if (answer.kind !== "prepared" || answer.prepared.length !== 1 || !live([pin])) return null;
    return pluginContextRecordFromChoice({
      scope,
      pin,
      choice,
      prepared: answer.prepared[0]!,
      contextId: randomUUID(),
    });
  };

  const actionsKey =
    input.scope === null || selection.status !== "read" || pins.length === 0
      ? null
      : JSON.stringify([input.environmentId, pins]);
  const [, setListed] = useState(0);
  const readActions = useEffectEvent((key: string) =>
    listActions().then((actions) => {
      if (actions === null) return;
      actionLists.set(key, actions);
      setListed((count) => count + 1);
    }),
  );
  // An action's label lives only in the plugin's code, so the runtime page reports it once per set of codecs.
  useEffect(() => {
    if (actionsKey !== null && !actionLists.has(actionsKey)) void readActions(actionsKey);
  }, [actionsKey]);

  const pick = async (action: CodecAction) => {
    const draftKeyAtStart = input.draftKey();
    if (draftKeyAtStart === null) return;
    const outcome = await pickPluginContext(action, {
      ask: async (title) =>
        (await prompt({
          title,
          placeholder: m(msg("Search")),
          initialValue: "",
          confirmText: m(msg("Search")),
        })) ?? null,
      search,
      choose: async (title, choices) =>
        choices[
          await chooseOption(
            title,
            choices.map((option) => ({ title: option.label, selected: false })),
          )
        ] ?? null,
      select,
      insert: input.insert,
      // The user may have sent, or left for another draft, while they searched.
      stillCurrent: () =>
        pickStillCurrent({
          draftKeyAtStart,
          draftKeyNow: latest.current.input.draftKey(),
          canEditNow: latest.current.input.canEdit,
        }),
    });
    if (outcome === "unavailable") alert(m(msg("Some context is unavailable")), "");
    else if (outcome === "empty") alert(m(msg("No results")), "");
    else if (outcome === "full")
      alert(
        m(msg("Too many context items")),
        m(msg("Remove some context from the draft and try again.")),
      );
  };
  const actions: ReadonlyArray<CodecAction> =
    !input.canEdit || actionsKey === null
      ? []
      : (actionLists.get(actionsKey) ?? []).filter(({ codecId }) => pinOf(codecId) !== undefined);
  // One pick at a time per composer: a second would ask for a search while the first asks.
  const pickRunning = useRef(false);
  const startPick = (action: CodecAction) => {
    if (!sheetMayOpen(pickRunning.current)) return false;
    pickRunning.current = true;
    void pick(action).finally(() => {
      pickRunning.current = false;
    });
    return true;
  };
  const runAction = (codecId: string) => {
    const action = actions.find((offered) => offered.codecId === codecId);
    return action !== undefined && startPick(action);
  };
  const items: ReadonlyArray<MenuItem> = actions.map((action) => ({
    id: `plugin-context:${action.codecId}`,
    title: action.label,
    icon: PLUGIN_ICON,
    onPress: () => void startPick(action),
  }));

  // Each request is its own page: a send never waits behind a search, nor is refused by one.
  const runner = running.map((page) => (
    <PluginRuntimeView
      key={`context:${page.key}`}
      environmentId={input.environmentId}
      mount={page.mount}
      handlers={bridge.handlers}
      label={m(msg("Plugins"))}
      headless
      onContextResult={(result) => page.wait.answer(result)}
      onFailed={() => page.wait.fail()}
    />
  ));
  return { items, actions, runAction, runner, prepareSend, search, select };
}
