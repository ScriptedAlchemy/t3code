import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import { isPluginRuntimeKind } from "@t3tools/client-runtime/pluginRuntime/contributions";
import {
  availablePluginCommands,
  commandRuntimeHandlers,
  type NativeCommandTarget,
  type NativeComposerView,
  nativeCommandComposer,
  type PluginCommandScope,
  pluginCommandMount,
} from "@t3tools/client-runtime/pluginRuntime/commands";
import {
  INTENT_ANSWER_TIMEOUT_MS,
  startIntentWait,
} from "@t3tools/client-runtime/pluginRuntime/composerIntent";
import {
  sendNeedsIntentGate,
  type SendDecision,
} from "@t3tools/client-runtime/pluginRuntime/intentRules";
import type {
  CommandMount,
  ComposerIntentMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { PluginRuntimeView } from "./PluginRuntimeView";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions";

/** The composer a command may act on, read when it starts and on each request. */
export interface PluginCommandComposer {
  readonly draftKey: string;
  readonly read: () => NativeComposerView;
  /** The actions this composer supports; one left out refuses its request. */
  readonly actions: Omit<NativeCommandTarget, "read">;
}

let runs = 0;

type GatedSend = Parameters<typeof startIntentWait>[0] & {
  /** An edited queued message, which web validates without preparing again. */
  readonly queuedEdit: boolean;
};

/**
 * The installed plugin commands for a composer's scope, as menu items, and the hidden runtime page
 * that runs the one picked. Like web's palette, a failed command is reported to the user.
 */
export function usePluginCommands(input: {
  readonly environmentId: EnvironmentId;
  readonly scope: PluginCommandScope;
  readonly canEdit: boolean;
  readonly composer: PluginCommandComposer;
}): {
  readonly items: ReadonlyArray<AppBarMenuItem>;
  readonly runner: ReactNode;
  /** Runs a send through the admitted releases' composer intent hooks, as web does first. */
  readonly gateSend: (send: GatedSend) => Promise<SendDecision>;
} {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(input.environmentId));
  const selection = usePluginRuntimeSelection(input.environmentId);
  const commands = selection.contributions.filter((entry) => isPluginRuntimeKind(entry, "command"));
  const intentHooks = selection.contributions.filter((entry) =>
    isPluginRuntimeKind(entry, "composer.intent.prepare", "composer.intent.validate"),
  );
  const [gating, setGating] = useState<{
    readonly key: number;
    readonly mount: ComposerIntentMount;
    readonly wait: ReturnType<typeof startIntentWait>;
  } | null>(null);
  const [running, setRunning] = useState<{
    readonly key: number;
    readonly title: string;
    readonly mount: CommandMount;
  } | null>(null);
  const latest = useRef(input.composer);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a running command acts on the composer as it is now, not as it was at the press
  useLayoutEffect(() => {
    latest.current = input.composer;
  });
  // Made on first use, outside render: it reads the composer as it is when a command asks.
  const native = useRef<ReturnType<typeof nativeCommandComposer> | null>(null);
  const composer = () => {
    if (native.current === null)
      native.current = nativeCommandComposer({
        draftKey: () => latest.current.draftKey,
        read: () => latest.current.read(),
        actions: () => latest.current.actions,
      });
    return native.current;
  };
  const admitted = admittedRuntimeReleases(config, input.environmentId);
  const items = availablePluginCommands(
    commands.filter(({ pluginId, releaseId }) =>
      admitted.some((entry) => entry.pluginId === pluginId && entry.releaseId === releaseId),
    ),
    input.scope,
    { canEdit: input.canEdit },
  ).map((command) => ({
    id: `plugin-command:${command.id}`,
    title: command.title,
    icon: "puzzlepiece.extension",
    onPress: () => {
      if (running !== null) return;
      runs += 1;
      setRunning({
        key: runs,
        title: command.title,
        mount: pluginCommandMount(command, input.scope, composer().snapshot(), admitted),
      });
    },
  }));
  const report = (title: string) =>
    Dialog.alert(gt`${title} failed`, gt`Check that the plugin is running and try again.`);
  const runner =
    running === null ? null : (
      <PluginRuntimeView
        key={running.key}
        environmentId={input.environmentId}
        mount={running.mount}
        handlers={commandRuntimeHandlers}
        label={running.title}
        fitContent
        composer={() => composer().handlers()}
        onCommandResult={(result) => {
          setRunning(null);
          if (result === "failed") report(running.title);
        }}
        onFailed={() => {
          setRunning(null);
          report(running.title);
        }}
      />
    );
  const gateSend = (send: GatedSend): Promise<SendDecision> => {
    const needed = sendNeedsIntentGate({
      selection: selection.status,
      declared: intentHooks,
      admitted,
      submissionTarget: "provider-turn",
    });
    const original = { text: send.text, dispatchMode: send.dispatchMode };
    if (!needed) return Promise.resolve({ decision: "allow", ...original });
    const { composer: snapshot } = composer().snapshot();
    // One send at a time; a second while one is checked is refused, never let through.
    if (gating !== null || snapshot === null)
      return Promise.resolve({ decision: "reject", message: null });
    return new Promise((resolve) => {
      runs += 1;
      const key = runs;
      const wait = startIntentWait(original, (decision) => {
        clearTimeout(timer);
        setGating((current) => (current?.key === key ? null : current));
        resolve(decision);
      });
      // A page that never answers rejects the send, never lets it through.
      const timer = setTimeout(wait.timeOut, INTENT_ANSWER_TIMEOUT_MS);
      setGating({
        key,
        wait,
        mount: {
          surface: "composer.intent",
          scope: input.scope,
          composer: { ...snapshot, text: send.text },
          submissionTarget: "provider-turn",
          ...(send.dispatchMode === undefined ? {} : { dispatchMode: send.dispatchMode }),
          prepare: !send.queuedEdit,
          admitted,
        },
      });
    });
  };
  const intentRunner =
    gating === null ? null : (
      <PluginRuntimeView
        key={`intent:${gating.key}`}
        environmentId={input.environmentId}
        mount={gating.mount}
        handlers={commandRuntimeHandlers}
        label={gt`Plugins`}
        fitContent
        onIntentResult={(result) => gating.wait.answer(result)}
        onFailed={() => gating.wait.fail()}
      />
    );
  return {
    items,
    runner: (
      <>
        {runner}
        {intentRunner}
      </>
    ),
    gateSend,
  };
}
