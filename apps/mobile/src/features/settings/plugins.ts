import { useAtomValue } from "@effect/atom-react";
import { displayPluginCatalog } from "@t3tools/client-runtime/pluginCatalog";
import {
  type PluginAction,
  pluginActionInput,
  pluginCommandProblem,
  pluginConfirmation,
} from "@t3tools/client-runtime/pluginCatalog/actions";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalog, PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const PLUGIN_LIST_INPUT = {};

/** The plugins on one environment and what this connection may do with them. */
export function usePlugins(environmentId: EnvironmentId, environment: string) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.pluginCatalog({ environmentId, input: PLUGIN_LIST_INPUT }),
  );
  const providers = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.providers,
  );
  const canChange = useAtomValue(serverEnvironment.changePlugins.permissionAtom(environmentId));
  const refreshPlugins = useAtomCommand(serverEnvironment.refreshPlugins, { reportFailure: false });
  const changePlugins = useAtomCommand(serverEnvironment.changePlugins, { reportFailure: false });
  /** What is in flight: a plugin and its action, or the check for updates. */
  const [pending, setPending] = useState<string | null>(null);
  // A confirmation can be answered after another change began, before this render sees it.
  const inFlight = useRef(false);

  const run = async <A, E>(
    key: string,
    failed: string,
    work: () => Promise<AtomCommandResult<A, E>>,
  ) => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setPending(key);
    const result = await work();
    // Another client may already have changed the plugin that this action targeted.
    if (result._tag === "Failure" && !isAtomCommandOutcomeUnknown(result)) query.refresh();
    inFlight.current = false;
    setPending(null);
    const problem = pluginCommandProblem(result, m);
    if (problem !== null) Dialog.alert(failed, [environment, problem].join(" · "));
    return problem === null;
  };
  const perform = (
    action: PluginAction,
    catalog: PluginCatalog,
    plugin: PluginCatalogEntry,
    done?: () => void,
  ) => {
    const input = pluginActionInput(action, plugin);
    if (input === null || pending !== null) return;
    const start = () =>
      void run(pluginActionKey(action, plugin), gt`Could not change plugins`, () =>
        changePlugins({ environmentId, input }),
      ).then((ok) => {
        if (ok) done?.();
      });
    const question = pluginConfirmation(action, catalog, plugin, environment);
    if (question === null) {
      start();
      return;
    }
    void Dialog.confirm({
      title: m(question.title),
      message: question.lines.map((line) => m(line)).join("\n\n"),
      confirmText: m(question.confirm),
      destructive: question.destructive,
      onConfirm: start,
    });
  };
  return {
    catalog:
      query.data &&
      displayPluginCatalog(
        query.data,
        (instanceId, name) =>
          providers?.find((provider) => provider.instanceId === instanceId)?.displayName ?? name,
      ),
    error: query.error,
    isLoading: query.isPending,
    retry: query.refresh,
    canChange,
    pending,
    perform,
    checkForUpdates: () =>
      void run("refresh", gt`Could not check for updates`, () =>
        refreshPlugins({ environmentId, input: { refresh: true } }),
      ),
  };
}

export const pluginActionKey = (action: PluginAction, plugin: PluginCatalogEntry) =>
  `${action}:${plugin.registryId ?? ""}:${plugin.pluginId}`;

/** Restarts one environment's server, after asking. */
export function useServerRestart(environmentId: EnvironmentId, environment: string) {
  const gt = useGT();
  const m = useMessages();
  const restart = useAtomCommand(serverEnvironment.restartServer, { reportFailure: false });
  const allowed = useAtomValue(serverEnvironment.restartServer.permissionAtom(environmentId));
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.serverRestart === true,
  );
  const start = async () => {
    const result = await restart({ environmentId, input: {} });
    if (isAtomCommandInterrupted(result)) return;
    const problem = pluginCommandProblem(result, m);
    if (problem !== null)
      Dialog.alert(gt`Could not restart T3 Code on ${{ environment }}`, problem);
  };
  return {
    available: supported && allowed,
    ask: () =>
      void Dialog.confirm({
        title: gt`Restart T3 Code on ${{ environment }}?`,
        message: gt`Running agents and commands in terminals there will stop.`,
        confirmText: gt({ context: "verb, restarts the server" })`Restart`,
        onConfirm: () => void start(),
      }),
  };
}
