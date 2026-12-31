import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { displayPluginCatalog } from "@t3tools/client-runtime/pluginCatalog";
import {
  pendingPluginChangeAtom,
  type PluginAction,
  pluginActionInput,
  pluginCommandProblem,
  pluginConfirmation,
} from "@t3tools/client-runtime/pluginCatalog/actions";
import {
  maySendPluginChange,
  rereadsAfterFailedChange,
} from "@t3tools/client-runtime/pluginCatalog/changeRules";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalog, PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";

const PLUGIN_LIST_INPUT = {};

/** apps/mobile's usePlugins: one environment's plugins and what this connection may do with them. */
export function usePlugins(environmentId: EnvironmentId, environment: string) {
  const m = useMessages();
  const atom = serverEnvironment.pluginCatalog({ environmentId, input: PLUGIN_LIST_INPUT });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const providers = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.providers,
  );
  const canChange = useAtomValue(serverEnvironment.changePlugins.permissionAtom(environmentId));
  const pendingAtom = pendingPluginChangeAtom(environmentId);
  const pending = useAtomValue(pendingAtom);
  const data = AsyncResult.getOrElse(result, () => null);

  const run = async <A, E>(
    key: string,
    failed: string,
    work: () => Promise<AtomCommandResult<A, E>>,
  ) => {
    // A confirmation can be answered after another change began, before this render sees it.
    if (!maySendPluginChange(appAtomRegistry.get(pendingAtom))) return false;
    appAtomRegistry.set(pendingAtom, key);
    const outcome = await work();
    // Another client may already have changed the plugin that this action targeted.
    if (
      rereadsAfterFailedChange(outcome._tag === "Failure", () =>
        isAtomCommandOutcomeUnknown(outcome),
      )
    )
      refresh();
    appAtomRegistry.set(pendingAtom, null);
    const problem = pluginCommandProblem(outcome, mNow);
    if (problem !== null) void showAlert(failed, [environment, problem].join(" · "));
    return problem === null;
  };
  const perform = async (
    action: PluginAction,
    catalog: PluginCatalog,
    plugin: PluginCatalogEntry,
    done?: () => void,
  ) => {
    const input = pluginActionInput(action, plugin);
    if (input === null || pending !== null) return;
    const question = pluginConfirmation(action, catalog, plugin, environment);
    if (
      question !== null &&
      !(await confirmAlert({
        title: mNow(question.title),
        message: question.lines.map((line) => mNow(line)).join("\n\n"),
        confirmTitle: mNow(question.confirm),
        destructive: question.destructive,
      }))
    )
      return;
    const ok = await run(
      pluginActionKey(action, plugin),
      mNow(msg("Could not change plugins")),
      async () => {
        const outcome = await runAtomCommand(appAtomRegistry, serverEnvironment.changePlugins, {
          environmentId,
          input,
        });
        if (outcome._tag === "Success" && outcome.value.notice)
          void showAlert(
            mNow(msg("Project intelligence")),
            [environment, outcome.value.notice].join(" · "),
          );
        return outcome;
      },
    );
    if (ok) done?.();
  };
  return {
    catalog:
      data &&
      displayPluginCatalog(
        data,
        (instanceId, name) =>
          providers?.find((provider) => provider.instanceId === instanceId)?.displayName ?? name,
      ),
    error: result._tag === "Failure" ? pluginCommandProblem(result, m) : null,
    isLoading: result.waiting,
    retry: refresh,
    canChange,
    pending,
    perform,
    checkForUpdates: () =>
      void run("refresh", mNow(msg("Could not check for updates")), () =>
        runAtomCommand(appAtomRegistry, serverEnvironment.refreshPlugins, {
          environmentId,
          input: { refresh: true },
        }),
      ),
  };
}

export const pluginActionKey = (action: PluginAction, plugin: PluginCatalogEntry) =>
  `${action}:${plugin.registryId ?? ""}:${plugin.pluginId}`;

/** Restarts one environment's server, after asking. */
export function useServerRestart(environmentId: EnvironmentId, environment: string) {
  const allowed = useAtomValue(serverEnvironment.restartServer.permissionAtom(environmentId));
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.serverRestart === true,
  );
  const ask = async () => {
    const confirmed = await confirmAlert({
      title: mNow(msg`Restart T3 Code on ${{ environment }}?`),
      message: mNow(msg("Running agents and commands in terminals there will stop.")),
      confirmTitle: mNow(msg({ context: "verb, restarts the server" })`Restart`),
    });
    if (!confirmed) return;
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.restartServer, {
      environmentId,
      input: {},
    });
    if (isAtomCommandInterrupted(result)) return;
    const problem = pluginCommandProblem(result, mNow);
    if (problem !== null)
      void showAlert(mNow(msg`Could not restart T3 Code on ${{ environment }}`), problem);
  };
  return { available: supported && allowed, ask: () => void ask() };
}
