import { NO_ENVIRONMENT_ID } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import {
  admittedPluginCommands,
  commandRuntimeHandlers,
  type PluginCommandScope,
  pluginCommandMount,
} from "@t3tools/client-runtime/pluginRuntime/commands";
import {
  isPluginRuntimeKind,
  type PluginRuntimeContribution,
} from "@t3tools/client-runtime/pluginRuntime/contributions";
import type { CommandMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  type PluginShortcutCommand,
  pluginShortcutBindings,
} from "@t3tools/client-runtime/pluginRuntime/shortcuts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useMemo, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";
import { PluginRuntimeView } from "./PluginRuntimeView.tsx";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions.ts";

interface PaletteRun {
  readonly key: number;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly mount: CommandMount;
}

// apps/mobile's pluginPaletteCommands. The palette closes before its pick runs, so the run lives with the keyboard provider instead.
let current: PaletteRun | null = null;
let runs = 0;
const listeners = new Set<() => void>();
function setRun(next: PaletteRun | null) {
  current = next;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface PluginPaletteCommand {
  readonly id: string;
  readonly title: string;
  readonly searchTerms: ReadonlyArray<string>;
  readonly shortcut: PluginRuntimeContribution["shortcut"];
  readonly run: () => void;
}

/**
 * The admitted plugin commands for the palette's scope, as web's palette lists them. The palette
 * has no composer, so composer commands stay in the composer's menu, and a command started here
 * gets no composer or thread to act on.
 */
export function usePluginPaletteCommands(
  environmentId: EnvironmentId | null,
  projectId: string | null,
  threadId: string | null,
): ReadonlyArray<PluginPaletteCommand> {
  const environment = environmentId ?? NO_ENVIRONMENT_ID;
  const config = useAtomValue(serverEnvironment.configValueAtom(environment));
  const { contributions } = usePluginRuntimeSelection(environment);
  return useMemo(() => {
    if (environmentId === null) return [];
    const scope: PluginCommandScope = { environmentId, projectId, threadId };
    const admitted = admittedRuntimeReleases(config, environmentId);
    const commands = contributions.filter((entry) => isPluginRuntimeKind(entry, "command"));
    return admittedPluginCommands(commands, admitted, scope, null).map((command) => ({
      id: `plugin-command:${command.id}`,
      title: command.title,
      searchTerms: [command.title, ...(command.searchTerms ?? [])],
      shortcut: command.shortcut,
      run: () => {
        if (current !== null) return;
        runs += 1;
        setRun({
          key: runs,
          environmentId,
          title: command.title,
          mount: pluginCommandMount(command, scope, { composer: null, thread: null }, admitted),
        });
      },
    }));
  }, [config, contributions, environmentId, projectId, threadId]);
}

/**
 * What each bindable declared shortcut runs in this scope: the palette's commands, so a shortcut
 * reaches only an admitted command offered here.
 */
export function usePluginShortcutCommands(
  environmentId: EnvironmentId | null,
  projectId: string | null,
  threadId: string | null,
): ReadonlyMap<PluginShortcutCommand, () => void> {
  const commands = usePluginPaletteCommands(environmentId, projectId, threadId);
  return useMemo(
    () =>
      new Map(
        [...pluginShortcutBindings(commands)].map(([key, command]) => [key, command.run] as const),
      ),
    [commands],
  );
}

/** Runs the plugin command last picked in the palette, headless, and reports a failure. */
export function PluginPaletteCommandRunner() {
  const m = useMessages();
  const run = useSyncExternalStore(subscribe, () => current);
  if (run === null) return null;
  const finish = (failed: boolean) => {
    setRun(null);
    const title = run.title;
    if (failed)
      void showAlert(
        m(msg`${{ title }} failed`),
        m(msg`Check that the plugin is running and try again.`),
      );
  };
  return (
    <PluginRuntimeView
      key={run.key}
      environmentId={run.environmentId}
      mount={run.mount}
      handlers={commandRuntimeHandlers}
      label={run.title}
      headless
      onCommandResult={(result) => finish(result === "failed")}
      onFailed={() => finish(true)}
    />
  );
}
