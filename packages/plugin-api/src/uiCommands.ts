import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  createContext,
  createElement,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import type {
  ComposerActions,
  ComposerController,
  ComposerSnapshot,
  PluginPageScope,
} from "./ui.ts";
import type { UiCommandShortcut } from "./uiCommandMetadata.ts";

export interface UiCommandContext {
  readonly scope: PluginPageScope;
  readonly composer?: ComposerController;
}

export interface UiCommandSnapshot {
  readonly scope: PluginPageScope;
  readonly composer?: ComposerSnapshot;
}

export interface UiCommandInvocation extends UiCommandSnapshot {
  readonly actions?: ComposerActions;
  readonly signal: AbortSignal;
  readonly idempotencyKey: string;
}

export interface UiCommandContribution {
  readonly localId: string;
  readonly kind: "command";
  readonly available?: (snapshot: UiCommandSnapshot) => boolean;
  readonly execute: (invocation: UiCommandInvocation) => void | Promise<void>;
}

export interface RegisteredUiCommand extends Omit<UiCommandContribution, "localId" | "kind"> {
  readonly id: string;
  readonly instanceId: number;
  readonly title: string;
  readonly scope: "environment" | "project" | "thread" | "composer";
  readonly searchTerms: ReadonlyArray<string>;
  readonly shortcut?: UiCommandShortcut;
}

interface CommandRegistry {
  readonly getSnapshot: () => {
    readonly commands: ReadonlyArray<RegisteredUiCommand>;
    readonly disposed: boolean;
  };
  readonly subscribe: (listener: () => void) => () => void;
}

export interface UiCommandSource {
  readonly getSnapshot: () => UiCommandContext;
  readonly subscribe: (listener: () => void) => () => void;
}

export type UiCommandResult = "completed" | "unavailable" | "changed" | "failed";

interface CommandLease {
  readonly isCurrent: () => boolean;
  readonly getSignal: () => AbortSignal;
}

export interface UiCommandRuntime {
  readonly getSnapshot: () => ReadonlyArray<{
    readonly command: RegisteredUiCommand;
    readonly available: boolean;
    readonly running: boolean;
  }>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly execute: (
    id: string,
    instanceId: number,
    lease?: CommandLease,
  ) => Promise<UiCommandResult>;
  readonly resume: () => void;
  readonly dispose: () => void;
}

const commandSnapshot = (context: UiCommandContext): UiCommandSnapshot =>
  Object.freeze({
    scope: Object.freeze({ ...context.scope }),
    ...(context.composer && { composer: context.composer.getSnapshot() }),
  });

function isAvailable(command: RegisteredUiCommand, snapshot: UiCommandSnapshot): boolean {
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

interface CommandExecutionState {
  readonly pending: Map<
    string,
    { readonly abort: AbortController; readonly result: Promise<UiCommandResult> }
  >;
  readonly listeners: Set<() => void>;
  version: number;
}
const executions = new WeakMap<CommandRegistry, CommandExecutionState>();
const executionKey = (command: RegisteredUiCommand, snapshot: UiCommandSnapshot) =>
  JSON.stringify([
    command.id,
    command.instanceId,
    snapshot.scope.environmentId,
    snapshot.scope.projectId,
    snapshot.scope.threadId,
    snapshot.composer?.draftKey,
  ]);

export function createUiCommandRuntime(
  registry: CommandRegistry,
  source: UiCommandSource,
): UiCommandRuntime {
  let shared = executions.get(registry);
  if (!shared) {
    shared = { pending: new Map(), listeners: new Set(), version: 0 };
    executions.set(registry, shared);
  }
  const state = shared;
  const owned = new Set<AbortController>();
  const localListeners = new Set<() => void>();
  let disposed = false;
  let cached: ReturnType<UiCommandRuntime["getSnapshot"]> = Object.freeze([]);
  let cacheRegistry: ReturnType<CommandRegistry["getSnapshot"]> | undefined;
  let cacheSource: UiCommandContext | undefined;
  let cacheComposer: ComposerSnapshot | undefined;
  let cacheVersion = -1;
  const publish = () => {
    state.version++;
    for (const listener of state.listeners) listener();
  };
  const publishLocal = () => {
    cacheVersion = -1;
    for (const listener of localListeners) listener();
  };
  const currentCommand = (id: string, instanceId: number) =>
    registry
      .getSnapshot()
      .commands.find((entry) => entry.id === id && entry.instanceId === instanceId);
  return {
    getSnapshot: () => {
      const composition = registry.getSnapshot();
      const context = source.getSnapshot();
      const composer = context.composer?.getSnapshot();
      if (
        cacheRegistry !== composition ||
        cacheSource !== context ||
        cacheComposer !== composer ||
        cacheVersion !== state.version
      ) {
        cacheRegistry = composition;
        cacheSource = context;
        cacheComposer = composer;
        cacheVersion = state.version;
        const snapshot = commandSnapshot(context);
        cached = Object.freeze(
          composition.commands.map((command) =>
            Object.freeze({
              command,
              available: !disposed && !composition.disposed && isAvailable(command, snapshot),
              running: state.pending.has(executionKey(command, snapshot)),
            }),
          ),
        );
      }
      return cached;
    },
    subscribe: (listener) => {
      localListeners.add(listener);
      state.listeners.add(listener);
      const unsubscribeRegistry = registry.subscribe(listener);
      const unsubscribeSource = source.subscribe(listener);
      return () => {
        localListeners.delete(listener);
        state.listeners.delete(listener);
        unsubscribeRegistry();
        unsubscribeSource();
      };
    },
    execute: (id, instanceId, lease) => {
      const command = currentCommand(id, instanceId);
      const context = source.getSnapshot();
      const snapshot = commandSnapshot(context);
      if (
        disposed ||
        lease?.isCurrent() === false ||
        registry.getSnapshot().disposed ||
        !command ||
        !isAvailable(command, snapshot)
      )
        return Promise.resolve("unavailable");
      const key = executionKey(command, snapshot);
      const previous = state.pending.get(key);
      if (previous) return previous.result;
      const abort = new AbortController();
      owned.add(abort);
      const signal = AbortSignal.any([
        abort.signal,
        AbortSignal.timeout(30_000),
        ...(lease ? [lease.getSignal()] : []),
      ]);
      const isCurrent = () => {
        const now = source.getSnapshot();
        return (
          !disposed &&
          !signal.aborted &&
          lease?.isCurrent() !== false &&
          !registry.getSnapshot().disposed &&
          currentCommand(id, instanceId)?.execute === command.execute &&
          now.scope.environmentId === snapshot.scope.environmentId &&
          now.scope.projectId === snapshot.scope.projectId &&
          now.scope.threadId === snapshot.scope.threadId &&
          now.composer === context.composer &&
          now.composer?.getSnapshot() === snapshot.composer
        );
      };
      const invalidate = () => {
        if (!isCurrent()) abort.abort();
      };
      const unsubscribeRegistry = registry.subscribe(invalidate);
      const unsubscribeSource = source.subscribe(invalidate);
      const unsubscribeComposer = context.composer?.subscribe(invalidate);
      let acted = false;
      const guard =
        <Args extends unknown[]>(action: (...args: Args) => boolean | void) =>
        (...args: Args) => {
          if (!isCurrent()) return false;
          const result = action(...args);
          if (result !== false) acted = true;
          return result;
        };
      const actions = context.composer?.actions;
      const invocation: UiCommandInvocation = Object.freeze({
        ...snapshot,
        signal,
        idempotencyKey: SecureRandom.uuidV4Unsafe(),
        ...(actions && {
          actions: Object.freeze({
            appendText: guard(actions.appendText),
            replaceText: guard(actions.replaceText),
            requestSubmit: guard(actions.requestSubmit),
            requestCancel: guard(actions.requestCancel),
            requestRuntimeMode: guard(actions.requestRuntimeMode),
            requestInteractionMode: guard(actions.requestInteractionMode),
            requestModelSelection: guard(actions.requestModelSelection),
            addContext: guard(actions.addContext),
            removeContext: guard(actions.removeContext),
          }),
        }),
      });
      const interrupted = new Promise<UiCommandResult>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            void Promise.resolve().then(() => resolve(acted ? "completed" : "changed"));
          },
          {
            once: true,
          },
        );
      });
      const result = Promise.race([
        Promise.resolve()
          .then(() => (isCurrent() ? command.execute(invocation) : undefined))
          .then(
            () => (acted || isCurrent() ? ("completed" as const) : ("changed" as const)),
            () => (signal.aborted ? ("changed" as const) : ("failed" as const)),
          ),
        interrupted,
      ]).finally(() => {
        abort.abort();
        unsubscribeRegistry();
        unsubscribeSource();
        unsubscribeComposer?.();
        if (state.pending.get(key)?.abort === abort) state.pending.delete(key);
        owned.delete(abort);
        publish();
      });
      state.pending.set(key, { abort, result });
      publish();
      return result;
    },
    resume: () => {
      if (!disposed) return;
      disposed = false;
      publishLocal();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const abort of owned) abort.abort();
      publishLocal();
    },
  };
}

const UiCommands = createContext<UiCommandRuntime | null>(null);
export const UiCommandLease = createContext<CommandLease | null>(null);

export function UiCommandProvider(props: {
  readonly runtime: UiCommandRuntime;
  readonly children?: ReactNode;
}) {
  return createElement(UiCommands, { value: props.runtime }, props.children);
}

export function useUiCommand(id: string) {
  const runtime = useContext(UiCommands);
  const lease = useContext(UiCommandLease);
  if (!runtime) throw new Error("UI commands require a host command scope.");
  const commands = useSyncExternalStore(
    runtime.subscribe,
    runtime.getSnapshot,
    runtime.getSnapshot,
  );
  const selected = commands.find(({ command }) => command.id === id);
  return {
    available: selected?.available ?? false,
    running: selected?.running ?? false,
    execute: () =>
      selected
        ? runtime.execute(id, selected.command.instanceId, lease ?? undefined)
        : Promise.resolve("unavailable" as const),
  };
}
