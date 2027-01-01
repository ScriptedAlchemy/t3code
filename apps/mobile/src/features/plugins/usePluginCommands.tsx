import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import {
  composerPartsToShow,
  isPluginRuntimeKind,
} from "@t3tools/client-runtime/pluginRuntime/contributions";
import {
  admittedPluginCommands,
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
import {
  type CommandMount,
  type ComposerEditorState,
  type ComposerIntentMount,
  PLUGIN_RUNTIME_HOSTED_KINDS,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { type ReactNode, useLayoutEffect, useState } from "react";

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
  /** What the page's editor draws this draft with: its caret, chip records and skills. */
  readonly editor: () => ComposerEditorState;
}

const renderedComposers = new WeakMap<object, PluginCommandComposer>();
const nativeComposers = new WeakMap<object, ReturnType<typeof nativeCommandComposer>>();

/** The hook's native composer, reading whatever its composer last rendered as. */
function nativeComposerFor(token: object) {
  let native = nativeComposers.get(token);
  if (native === undefined) {
    const rendered = () => {
      const composer = renderedComposers.get(token);
      if (composer === undefined) throw new Error("The composer has not rendered yet.");
      return composer;
    };
    native = nativeCommandComposer({
      draftKey: () => rendered().draftKey,
      read: () => rendered().read(),
      actions: () => rendered().actions,
    });
    nativeComposers.set(token, native);
  }
  return native;
}

/** The composer parts the runtime hosts; the editor joins once it is verified on devices. */
type ComposerPartKind = Parameters<typeof composerPartsToShow>[2][number];
const COMPOSER_PART_KIND_SET: ReadonlySet<string> = new Set<ComposerPartKind>([
  "toolbar",
  "composer.editor",
  "decorator",
  "replacement",
  "composer.layout",
]);
/** The composer parts the runtime hosts; the rest join once they are verified on devices. */
const COMPOSER_PART_KINDS = (PLUGIN_RUNTIME_HOSTED_KINDS as ReadonlyArray<string>).filter(
  (kind): kind is ComposerPartKind => COMPOSER_PART_KIND_SET.has(kind),
);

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
  /** A plugin's editor, drawn by web's composer renderer as the active editor; null for native. */
  readonly editor: ReactNode;
  /** The admitted plugins' composer toolbar, beside the native controls. */
  readonly toolbar: ReactNode;
  /**
   * The whole composer as decorators, a replacement or a layout wrap it, drawn on the page from
   * web's composer parts over the native draft; null for native.
   */
  readonly composer: ReactNode;
  /** Whether the page draws the draft's images, so the native client should make thumbnails. */
  readonly wantsThumbnails: boolean;
} {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(input.environmentId));
  const selection = usePluginRuntimeSelection(input.environmentId);
  const commands = selection.contributions.filter((entry) => isPluginRuntimeKind(entry, "command"));
  const intentHooks = selection.contributions.filter((entry) =>
    isPluginRuntimeKind(entry, "composer.intent.prepare", "composer.intent.validate"),
  );
  // A part whose page failed, or found nothing it may draw, gives way to the native composer.
  const [failedParts, setFailedParts] = useState<ReadonlySet<string>>(() => new Set());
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
  // One native composer per mounted hook; requests read the composer as it last rendered.
  const [token] = useState(() => ({}));
  const native = nativeComposerFor(token);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a running command or composer part acts on the composer as it is now, not as it was when it started
  useLayoutEffect(() => {
    renderedComposers.set(token, input.composer);
  });
  const composer = () => native;
  const admitted = admittedRuntimeReleases(config, input.environmentId);
  const items = admittedPluginCommands(commands, admitted, input.scope, {
    canEdit: input.canEdit,
  }).map((command) => ({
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
        handlers={{
          ...commandRuntimeHandlers,
          ...capabilityHandlers(running.mount, { composer: { target: () => composer().target() } }),
        }}
        label={running.title}
        fitContent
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
  const shownParts = composerPartsToShow(selection.contributions, admitted, COMPOSER_PART_KINDS);
  const partState =
    !shownParts.toolbar && !shownParts.editor && !shownParts.composer
      ? null
      : native.snapshotOf(input.composer.draftKey, input.composer.read());
  const composerPart = (part: "toolbar" | "editor" | "composer") => {
    if (partState === null || !shownParts[part]) return null;
    const key = JSON.stringify([input.composer.draftKey, part, admitted]);
    const state = { ...partState, editor: part === "toolbar" ? null : input.composer.editor() };
    if (failedParts.has(key)) return null;
    const mount = {
      surface: "composer.surface" as const,
      part,
      scope: input.scope,
      ...state,
      admitted,
    };
    return (
      <PluginRuntimeView
        key={key}
        environmentId={input.environmentId}
        mount={mount}
        handlers={{
          ...commandRuntimeHandlers,
          ...capabilityHandlers(mount, { composer: { target: () => native.target() } }),
        }}
        label={part === "toolbar" ? gt`Plugins` : gt`Message editor`}
        fitContent
        composerState={state}
        onFailed={() => setFailedParts((current) => new Set([...current, key]))}
      />
    );
  };
  return {
    composer: composerPart("composer"),
    // The page draws the draft's images only where it draws the editor or the whole composer.
    wantsThumbnails: shownParts.editor || shownParts.composer,
    editor: composerPart("editor"),
    toolbar: composerPart("toolbar"),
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
