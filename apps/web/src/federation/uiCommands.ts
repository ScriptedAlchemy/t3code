import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  createUiCommandRuntime,
  matchesUiCommandShortcut,
  type ComposerController,
  type PluginPageScope,
  type UiCommandContext,
  type UiCommandSource,
} from "@t3tools/plugin-api/ui";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";

import { isMacPlatform } from "../lib/utils";
import { hasCommandForKeyDown, registerCommands } from "../shortcuts/dispatcher";
import { getUiComposition } from "./uiComposition";

const controllers = new Set<ComposerController>();
const controllerListeners = new Set<() => void>();
let controllerSnapshot: ReadonlyArray<ComposerController> = Object.freeze([]);

function publishControllers() {
  controllerSnapshot = Object.freeze([...controllers]);
  for (const listener of controllerListeners) listener();
}

function subscribeControllers(listener: () => void) {
  controllerListeners.add(listener);
  return () => {
    controllerListeners.delete(listener);
  };
}

const getControllers = () => controllerSnapshot;

function createScopeSource(initial: UiCommandContext) {
  let current = initial;
  const listeners = new Set<() => void>();
  let unsubscribeComposer: (() => void) | undefined;
  const publish = () => {
    for (const listener of listeners) listener();
  };
  const connect = () => {
    unsubscribeComposer?.();
    unsubscribeComposer = listeners.size ? current.composer?.subscribe(publish) : undefined;
  };
  return {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      connect();
      return () => {
        listeners.delete(listener);
        connect();
      };
    },
    update: (next: UiCommandContext) => {
      if (
        current.composer === next.composer &&
        current.scope.environmentId === next.scope.environmentId &&
        current.scope.projectId === next.scope.projectId &&
        current.scope.threadId === next.scope.threadId
      )
        return;
      current = Object.freeze({ ...next, scope: Object.freeze({ ...next.scope }) });
      connect();
      publish();
    },
  } satisfies UiCommandSource & { readonly update: (next: UiCommandContext) => void };
}

function composerScope(controller: ComposerController): PluginPageScope {
  const snapshot = controller.getSnapshot();
  return {
    environmentId: EnvironmentId.make(snapshot.environmentId),
    ...(snapshot.projectId && { projectId: ProjectId.make(snapshot.projectId) }),
    ...(snapshot.threadId && { threadId: ThreadId.make(snapshot.threadId) }),
  };
}

export function useComposerUiCommands(controller: ComposerController, publishToPalette = true) {
  const [source] = useState(() =>
    createScopeSource({ scope: composerScope(controller), composer: controller }),
  );
  const [runtime] = useState(() => createUiCommandRuntime(getUiComposition(), source));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publishes the retained composer to command consumers and revokes pending work when its owning surface unmounts.
  useLayoutEffect(() => {
    runtime.resume();
    let publishedScope = composerScope(controller);
    if (publishToPalette) {
      controllers.add(controller);
      publishControllers();
    }
    const unsubscribe = controller.subscribe(() => {
      const scope = composerScope(controller);
      source.update({ scope, composer: controller });
      if (
        publishToPalette &&
        (scope.environmentId !== publishedScope.environmentId ||
          scope.projectId !== publishedScope.projectId ||
          scope.threadId !== publishedScope.threadId)
      ) {
        publishedScope = scope;
        publishControllers();
      }
    });
    return () => {
      runtime.dispose();
      unsubscribe();
      if (publishToPalette) {
        controllers.delete(controller);
        publishControllers();
      }
    };
  }, [controller, runtime, source, publishToPalette]);
  return runtime;
}

/** View hosts share command authority without installing a keyboard scope for each row. */
export function useUiCommandRuntime(scope?: PluginPageScope, keyboard = false) {
  const availableControllers = useSyncExternalStore(
    subscribeControllers,
    getControllers,
    getControllers,
  );
  const { environmentId, projectId, threadId } = scope ?? {};
  const matching = environmentId
    ? availableControllers.filter((controller) => {
        const snapshot = controller.getSnapshot();
        return (
          snapshot.environmentId === environmentId &&
          (snapshot.projectId === (projectId ?? null) ||
            (projectId === undefined && threadId !== undefined)) &&
          snapshot.threadId === (threadId ?? null)
        );
      })
    : [];
  const composer = matching.length === 1 ? matching[0] : undefined;
  const retainedProjectId = composer?.getSnapshot().projectId;
  // An unlisted thread can render from its detail before its project reaches the shell.
  // Only one retained controller for that exact environment/thread may complete the scope.
  const resolvedProjectId =
    projectId ?? (threadId && retainedProjectId ? ProjectId.make(retainedProjectId) : undefined);
  const [source] = useState(() =>
    createScopeSource({ scope: scope ?? {}, ...(composer && { composer }) }),
  );
  const [runtime] = useState(() => createUiCommandRuntime(getUiComposition(), source));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Changes command authority with the committed route and currently retained composer; old invocations are cancelled by the runtime.
  useLayoutEffect(() => {
    source.update({
      scope: {
        ...(environmentId && { environmentId }),
        ...(resolvedProjectId && { projectId: resolvedProjectId }),
        ...(threadId && { threadId }),
      },
      ...(composer && { composer }),
    });
  }, [source, environmentId, resolvedProjectId, threadId, composer]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Owns command lifetime and, only for the workspace shortcut host, one fallback keyboard scope; disposal revokes pending actions.
  useLayoutEffect(() => {
    runtime.resume();
    const unregister = keyboard
      ? registerCommands(
          {},
          {
            onKeyDown: (event) => {
              if (
                event.defaultPrevented ||
                event.repeat ||
                event.isComposing ||
                event.getModifierState("AltGraph") ||
                hasCommandForKeyDown(event)
              )
                return false;
              if (
                event.target instanceof Element &&
                event.target.closest(
                  '[role="dialog"], [role="alertdialog"], [data-keybinding-capture], .xterm, [data-preview-focus]',
                )
              )
                return false;
              const apple = isMacPlatform(navigator.platform);
              const selected = runtime
                .getSnapshot()
                .find(
                  ({ command, available }) =>
                    available &&
                    command.shortcut &&
                    matchesUiCommandShortcut(command.shortcut, event, apple),
                );
              if (!selected) return false;
              event.preventDefault();
              void runtime.execute(selected.command.id, selected.command.instanceId);
              return true;
            },
          },
        )
      : undefined;
    return () => {
      unregister?.();
      runtime.dispose();
    };
  }, [runtime, keyboard]);
  return runtime;
}

function useScopedUiCommands(scope?: PluginPageScope, keyboard = false) {
  const runtime = useUiCommandRuntime(scope, keyboard);
  const commands = useSyncExternalStore(
    runtime.subscribe,
    runtime.getSnapshot,
    runtime.getSnapshot,
  );
  return { commands, runtime };
}

export function usePaletteUiCommands(scope?: PluginPageScope) {
  return useScopedUiCommands(scope);
}
