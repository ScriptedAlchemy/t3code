import type { PluginRuntimeContribution } from "./contributions.ts";
import type { PluginRuntimeComposerHandlers, PluginRuntimeHandlers } from "./host.ts";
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

export function pluginCommandMount(
  command: Pick<PluginRuntimeContribution, "id">,
  scope: PluginCommandScope,
  composer: PluginRuntimeComposer | null,
  admitted: CommandMount["admitted"],
): CommandMount {
  return { surface: "command", contributionId: command.id, scope, composer, admitted };
}

/** A command page asks only for composer edits; every other request is answered unavailable. */
export const commandRuntimeHandlers: PluginRuntimeHandlers = {};

/**
 * Applies a command's composer edits to a native draft, like web's composer actions: an edit
 * carrying `expectedRevision` is refused once the draft has changed since that revision.
 */
export function composerCommandHandlers(draft: {
  /** The draft as it is now, with a revision that changes on every edit. */
  readonly read: () => {
    readonly text: string;
    readonly revision: number;
    readonly canEdit: boolean;
    readonly canSubmit: boolean;
  };
  readonly write: (text: string) => void;
  /** Sends the draft; false when the composer cannot send it now. */
  readonly submit: () => boolean;
}): PluginRuntimeComposerHandlers {
  const current = (expectedRevision: number | undefined) => {
    const now = draft.read();
    return now.canEdit && (expectedRevision === undefined || expectedRevision === now.revision)
      ? now
      : null;
  };
  return {
    "composer.appendText": ({ text, expectedRevision }) => {
      const now = current(expectedRevision);
      if (now === null) return false;
      draft.write(now.text + text);
      return true;
    },
    "composer.replaceText": ({ text, expectedRevision }) => {
      if (current(expectedRevision) === null) return false;
      draft.write(text);
      return true;
    },
    "composer.requestSubmit": ({ expectedRevision }) => {
      const now = current(expectedRevision);
      return now !== null && now.canSubmit && draft.submit();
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
