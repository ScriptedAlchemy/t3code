import type { ComposerTurnRequest } from "./uiComposerThread.ts";
import type {
  ComposerActions,
  ComposerController,
  ComposerSnapshot,
  PluginPageScope,
} from "./ui.ts";
import type { UiCommandShortcut } from "./uiMetadata.ts";

export interface UiCommandSnapshot {
  readonly scope: PluginPageScope;
  readonly composer?: ComposerSnapshot;
}

export interface UiCommandInvocation extends UiCommandSnapshot {
  /** Present when the host has exactly one composer for this scope. Calls fail after the run ends. */
  readonly actions?: ComposerActions;
  readonly signal: AbortSignal;
}

export interface UiCommandContribution {
  readonly localId: string;
  readonly kind: "command";
  /** Must be synchronous and cheap: the host calls it whenever it lists commands. */
  readonly available?: (snapshot: UiCommandSnapshot) => boolean;
  readonly execute: (invocation: UiCommandInvocation) => void | Promise<void>;
}

export interface UiCommandDeclaration {
  readonly title: string;
  readonly scope: "environment" | "project" | "thread" | "composer";
  readonly searchTerms: ReadonlyArray<string>;
  readonly shortcut?: UiCommandShortcut;
}

export type UiCommandResult = "completed" | "unavailable" | "changed" | "failed";

const COMMAND_TIMEOUT_MS = 30_000;

export function uiCommandSnapshot(
  scope: PluginPageScope,
  composer: ComposerController | undefined,
): UiCommandSnapshot {
  const { environmentId, projectId, threadId } = scope;
  return Object.freeze({
    scope: Object.freeze({
      ...(environmentId && { environmentId }),
      ...(projectId && { projectId }),
      ...(threadId && { threadId }),
    }),
    ...(composer && { composer: composer.getSnapshot() }),
  });
}

export function isUiCommandAvailable(
  command: UiCommandDeclaration & Pick<UiCommandContribution, "available">,
  snapshot: UiCommandSnapshot,
): boolean {
  if (!snapshot.scope.environmentId) return false;
  if (command.scope === "project" && !snapshot.scope.projectId) return false;
  if (command.scope === "thread" && !snapshot.scope.threadId) return false;
  if (command.scope === "composer" && !snapshot.composer?.canEdit) return false;
  try {
    const availability: unknown = command.available?.(snapshot) ?? true;
    if (availability instanceof Promise) {
      void availability.catch(() => {});
      return false;
    }
    return availability === true;
  } catch {
    return false;
  }
}

/**
 * Runs one command against a captured scope. Composer actions stop working once the run settles,
 * times out, or `isCurrent` reports that the scope, composer or registration moved on.
 */
export async function runUiCommand(
  command: UiCommandDeclaration & Omit<UiCommandContribution, "localId" | "kind">,
  scope: PluginPageScope,
  composer: ComposerController | undefined,
  isCurrent: () => boolean,
): Promise<UiCommandResult> {
  const snapshot = uiCommandSnapshot(scope, composer);
  if (!isCurrent() || !isUiCommandAvailable(command, snapshot)) return "unavailable";
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(COMMAND_TIMEOUT_MS)]);
  const live = () => !signal.aborted && isCurrent();
  const guard =
    <Args extends unknown[]>(action: (...args: Args) => boolean | void) =>
    (...args: Args) =>
      live() ? action(...args) : false;
  const actions = composer?.actions;
  const invocation: UiCommandInvocation = Object.freeze({
    ...snapshot,
    signal,
    ...(actions && {
      actions: Object.freeze({
        supportsExpectedRevision: actions.supportsExpectedRevision === true,
        appendText: guard(actions.appendText),
        replaceText: guard(actions.replaceText),
        requestSubmit: guard(actions.requestSubmit),
        requestInteractionMode: guard(actions.requestInteractionMode),
        requestModelSelection: guard(actions.requestModelSelection),
        requestCompact: () => live() && actions.requestCompact(),
        startTurn: async (request: ComposerTurnRequest) =>
          live() && (await actions.startTurn(request)),
      }),
    }),
  });
  const interrupted = new Promise<UiCommandResult>((resolve) => {
    signal.addEventListener("abort", () => resolve("changed"), { once: true });
  });
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => command.execute(invocation))
        .then(
          () => (isCurrent() ? ("completed" as const) : ("changed" as const)),
          () => (signal.aborted ? ("changed" as const) : ("failed" as const)),
        ),
      interrupted,
    ]);
  } finally {
    abort.abort();
  }
}

export function matchesUiCommandShortcut(
  shortcut: UiCommandShortcut,
  event: {
    readonly code: string;
    readonly ctrlKey: boolean;
    readonly metaKey: boolean;
    readonly shiftKey: boolean;
    readonly altKey: boolean;
  },
  applePlatform: boolean,
): boolean {
  return (
    event.code === shortcut.code &&
    (applePlatform ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
    event.shiftKey === shortcut.shift &&
    event.altKey === shortcut.alt
  );
}
