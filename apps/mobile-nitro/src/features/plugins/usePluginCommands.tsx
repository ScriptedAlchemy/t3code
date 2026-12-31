import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import {
  availablePluginCommands,
  commandRuntimeHandlers,
  composerCommandHandlers,
  draftRevision,
  type PluginCommandScope,
  pluginCommandMount,
} from "@t3tools/client-runtime/pluginRuntime/commands";
import type {
  CommandMount,
  PluginRuntimeComposer,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import type { MenuItem } from "../../ui/NavigationBar.tsx";
import { showAlert } from "../../ui/uikit.ts";
import { PLUGIN_ICON } from "../settings/PluginIcon.tsx";
import { PluginRuntimeView } from "./PluginRuntimeView.tsx";
import { usePluginRuntimeContributions } from "./usePluginRuntimeContributions.ts";

/** The composer a command may edit, read when it starts and on each edit. */
export interface PluginCommandComposer {
  readonly draftKey: string;
  readonly read: () => Omit<PluginRuntimeComposer, "draftKey" | "revision">;
  readonly write: (text: string) => void;
  /** Sends the draft; false when the composer cannot send it now. */
  readonly submit: () => boolean;
}

let runs = 0;

/**
 * The installed plugin commands for a composer's scope, as menu items, and the hidden runtime page
 * that runs the one picked. Like web's palette, a failed command is reported to the user.
 */
export function usePluginCommands(input: {
  readonly environmentId: EnvironmentId;
  readonly scope: PluginCommandScope;
  readonly canEdit: boolean;
  readonly composer: PluginCommandComposer;
}): { readonly items: ReadonlyArray<MenuItem>; readonly runner: ReactNode } {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(input.environmentId));
  const commands = usePluginRuntimeContributions(input.environmentId, "command");
  const [running, setRunning] = useState<{
    readonly key: number;
    readonly title: string;
    readonly mount: CommandMount;
  } | null>(null);
  const latest = useRef(input.composer);
  useLayoutEffect(() => {
    latest.current = input.composer;
  });
  const revisions = useRef(new Map<string, (text: string) => number>());
  const readComposer = (): PluginRuntimeComposer => {
    const { draftKey } = latest.current;
    let revision = revisions.current.get(draftKey);
    if (revision === undefined) {
      revision = draftRevision();
      revisions.current.set(draftKey, revision);
    }
    const draft = latest.current.read();
    return { ...draft, draftKey, revision: revision(draft.text) };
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
    icon: PLUGIN_ICON,
    onPress: () => {
      if (running !== null) return;
      runs += 1;
      setRunning({
        key: runs,
        title: command.title,
        mount: pluginCommandMount(command, input.scope, readComposer(), admitted),
      });
    },
  }));
  const report = (title: string) =>
    void showAlert(
      m(msg`${{ title }} failed`),
      m(msg`Check that the plugin is running and try again.`),
    );
  const runner =
    running === null ? null : (
      <PluginRuntimeView
        key={running.key}
        environmentId={input.environmentId}
        mount={running.mount}
        handlers={commandRuntimeHandlers}
        label={running.title}
        fitContent
        composer={() =>
          composerCommandHandlers({
            read: readComposer,
            write: (text) => latest.current.write(text),
            submit: () => latest.current.submit(),
          })
        }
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
  return { items, runner };
}
