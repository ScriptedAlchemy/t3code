import type { PluginRuntimeContribution } from "./contributions.ts";
import type { PluginRuntimeComposerHandlers, PluginRuntimeHandlers } from "./host.ts";
import {
  acceptedTurn,
  mayChooseMode,
  mayChooseModel,
  mayCompact,
  mayEdit,
  type NativeComposerState,
  type PluginTurn,
} from "./commandRules.ts";
import type { CommandMount, PluginRuntimeComposer } from "./protocol.ts";

export interface PluginCommandScope {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
}

/**
 * The runtime commands a native composer offers for its scope, as web's palette filters them by
 * declared scope. The plugin's own `available` check runs in the page, which reports
 * `unavailable` when it declines.
 */
export function availablePluginCommands(
  contributions: ReadonlyArray<PluginRuntimeContribution>,
  scope: PluginCommandScope,
  composer: Pick<PluginRuntimeComposer, "canEdit"> | null,
): ReadonlyArray<PluginRuntimeContribution> {
  return contributions.filter(({ surface, commandScope }) => {
    if (surface !== "command") return false;
    switch (commandScope) {
      case "project":
        return scope.projectId !== null;
      case "thread":
        return scope.threadId !== null;
      case "composer":
        return composer?.canEdit === true;
      default:
        return true;
    }
  });
}

/** The commands `availablePluginCommands` offers from the releases the host admits for the scope. */
export function admittedPluginCommands(
  contributions: ReadonlyArray<PluginRuntimeContribution>,
  admitted: CommandMount["admitted"],
  scope: PluginCommandScope,
  composer: Pick<PluginRuntimeComposer, "canEdit"> | null,
): ReadonlyArray<PluginRuntimeContribution> {
  return availablePluginCommands(
    contributions.filter(({ pluginId, releaseId }) =>
      admitted.some((entry) => entry.pluginId === pluginId && entry.releaseId === releaseId),
    ),
    scope,
    composer,
  );
}

export function pluginCommandMount(
  command: Pick<PluginRuntimeContribution, "id">,
  scope: PluginCommandScope,
  at: Pick<CommandMount, "composer" | "thread">,
  admitted: CommandMount["admitted"],
): CommandMount {
  return { surface: "command", contributionId: command.id, scope, ...at, admitted };
}

/** A command page asks only for composer edits; every other request is answered unavailable. */
export const commandRuntimeHandlers: PluginRuntimeHandlers = {};

/** What a native composer gives a running command: its state and the actions it supports. */
export interface NativeCommandTarget {
  readonly read: () => NativeComposerState;
  readonly write: (text: string) => void;
  /** Sends the draft; false when the composer cannot send it now. */
  readonly submit: () => boolean;
  /**
   * Mode, model, compact and turn are web's command operations, which every client must carry out.
   * A composer with no such control answers false itself, so a client that leaves one out fails
   * type checking instead of silently refusing what web does.
   */
  readonly chooseMode: (mode: "default" | "plan") => boolean;
  readonly chooseModel: (choice: {
    readonly instanceId: string;
    readonly model: string;
  }) => boolean;
  /** Each below is absent where the composer has no such control; the request is then refused. */
  /** Moves the draft's caret, where the native menus and voice input then act. */
  readonly select?: (selection: { readonly start: number; readonly end: number }) => boolean;
  /** The native composer's remove on one of its draft attachments. */
  readonly removeAttachment?: (attachmentId: string) => boolean;
  /** The native composer's Stop. */
  readonly interrupt?: () => boolean;
  /** Opens the native composer's own model picker over the page. */
  readonly openModelPicker?: () => boolean;
  /** Runs one of the native composer's context codec actions, as its menu item does. */
  readonly runContextAction?: (codecId: string) => boolean;
  /** Sends `/compact` on its own, leaving the draft alone. Required, as `chooseMode` is. */
  readonly compact: () => boolean;
  /**
   * Starts the turn the composer took, leaving the draft alone: on this thread, or in a new one
   * from the same checkout. Settles with whether the server took it. Required, as `chooseMode` is.
   */
  readonly startTurn: (turn: PluginTurn) => Promise<boolean>;
}

/**
 * Applies a command's composer actions to a native composer, by the rules web's composer applies
 * them: an edit naming a stale revision is refused, and each choice is checked against the
 * composer as it is now.
 */
export function composerCommandHandlers(
  target: NativeCommandTarget,
): PluginRuntimeComposerHandlers {
  const editable = (expectedRevision: number | undefined) => {
    const now = target.read();
    return mayEdit(now, expectedRevision) ? now : null;
  };
  return {
    "composer.appendText": ({ text, expectedRevision }) => {
      const now = editable(expectedRevision);
      if (now === null) return false;
      target.write(now.text + text);
      return true;
    },
    "composer.replaceText": ({ text, expectedRevision }) => {
      if (editable(expectedRevision) === null) return false;
      target.write(text);
      return true;
    },
    "composer.requestSubmit": ({ expectedRevision }) => {
      const now = editable(expectedRevision);
      return now !== null && now.canSubmit && target.submit();
    },
    "composer.requestInteractionMode": ({ mode, expectedRevision }) =>
      mayChooseMode(target.read(), mode, expectedRevision) && target.chooseMode(mode),
    "composer.requestModelSelection": ({ choice, expectedRevision }) =>
      mayChooseModel(target.read(), choice, expectedRevision) && target.chooseModel(choice),
    "composer.select": ({ start, end }) => {
      const { text } = target.read();
      // A caret outside the draft the host has now belongs to an older draft.
      return (
        target.select !== undefined &&
        start >= 0 &&
        start <= end &&
        end <= text.length &&
        target.select({ start, end })
      );
    },
    "composer.removeAttachment": ({ attachmentId }) =>
      target.removeAttachment !== undefined &&
      mayEdit(target.read()) &&
      target.removeAttachment(attachmentId),
    "composer.interrupt": () => target.interrupt !== undefined && target.interrupt(),
    "composer.openModelPicker": () =>
      target.openModelPicker !== undefined && mayEdit(target.read()) && target.openModelPicker(),
    "composer.runContextAction": ({ codecId }) =>
      target.runContextAction !== undefined &&
      mayEdit(target.read()) &&
      target.runContextAction(codecId),
    "composer.requestCompact": () => mayCompact(target.read()) && target.compact(),
    "composer.startTurn": async (request) => {
      const turn = acceptedTurn(target.read(), request);
      return turn !== null && target.startTurn(turn);
    },
  };
}

/** A native composer's full view for a command, as the client reads it now. */
export interface NativeComposerView extends Omit<
  NativeComposerState,
  "revision" | "compactionAvailable" | "proposedPlanId"
> {
  readonly attachmentCount: number;
  readonly disabledReason: string | null;
  readonly isRunning: boolean;
  readonly interactionMode: "default" | "plan";
  readonly modelSelection: { readonly instanceId: string; readonly model: string } | null;
  readonly availableModels: ReadonlyArray<{
    readonly instanceId: string;
    readonly model: string;
    readonly label: string;
  }>;
  /** False for a draft with no thread yet, which has neither compaction nor new turns. */
  readonly hasThread: boolean;
  /** Null when the provider cannot compact on request. */
  readonly compaction: { readonly disabledReason: string | null } | null;
  /** The thread's active proposed plan while it is idle. */
  readonly proposedPlan: {
    readonly id: string;
    readonly title: string | null;
    readonly markdown: string;
  } | null;
}

/**
 * Reads a native composer for commands, giving its draft a revision that advances whenever its
 * text changes, and the mount snapshot and handlers built from it.
 */
export function nativeCommandComposer(input: {
  readonly draftKey: () => string;
  readonly read: () => NativeComposerView;
  readonly actions: () => Omit<NativeCommandTarget, "read">;
}) {
  const revisions = new Map<string, (text: string) => number>();
  const revisionOf = (draftKey: string, text: string) => {
    let revision = revisions.get(draftKey);
    if (revision === undefined) {
      revision = draftRevision();
      revisions.set(draftKey, revision);
    }
    return revision(text);
  };
  const state = () => {
    const draftKey = input.draftKey();
    const view = input.read();
    return { draftKey, view, revision: revisionOf(draftKey, view.text) };
  };
  /** The mount snapshot of a given draft and view, such as the ones a render just read. */
  const snapshotOf = (
    draftKey: string,
    view: NativeComposerView,
  ): { readonly composer: PluginRuntimeComposer; readonly thread: CommandMount["thread"] } => ({
    composer: {
      draftKey,
      revision: revisionOf(draftKey, view.text),
      text: view.text,
      attachmentCount: view.attachmentCount,
      canEdit: view.canEdit,
      canSubmit: view.canSubmit,
      disabledReason: view.disabledReason,
      isRunning: view.isRunning,
      interactionMode: view.interactionMode,
      planModeAvailable: view.planModeAvailable,
      modelSelection: view.modelSelection,
      availableModels: view.availableModels,
    },
    thread: view.hasThread
      ? {
          compaction: view.compaction,
          canStartTurn: view.canStartTurn,
          proposedPlan: view.proposedPlan,
        }
      : null,
  });
  /** The native composer as the composer capability's service, read as it is now. */
  const target = (): NativeCommandTarget => ({
    ...input.actions(),
    read: () => {
      const { view, revision } = state();
      return {
        ...view,
        revision,
        compactionAvailable:
          view.hasThread && view.compaction !== null && view.compaction.disabledReason === null,
        canStartTurn: view.hasThread && view.canStartTurn,
        canStartNewThread: view.hasThread && view.canStartNewThread,
        proposedPlanId: view.hasThread ? (view.proposedPlan?.id ?? null) : null,
      };
    },
  });
  return {
    snapshotOf,
    snapshot: () => snapshotOf(input.draftKey(), input.read()),
    target,
    handlers(): PluginRuntimeComposerHandlers {
      return composerCommandHandlers(target());
    },
  };
}

/**
 * A revision for a native draft that has none of its own: it advances whenever the text read
 * differs from the last read, so a command's `expectedRevision` fails once the user has typed.
 */
export function draftRevision(): (text: string) => number {
  let last: string | null = null;
  let revision = 0;
  return (text) => {
    if (text !== last) {
      if (last !== null) revision += 1;
      last = text;
    }
    return revision;
  };
}
