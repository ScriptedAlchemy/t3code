import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { displayPluginCatalog } from "@t3tools/client-runtime/pluginCatalog";
import {
  pendingPluginChangeAtom,
  pluginCommandProblem,
  pluginController,
} from "@t3tools/client-runtime/pluginCatalog/actions";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { confirmAlert, prompt, showAlert } from "../../ui/uikit.ts";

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
  const controller = pluginController({
    environment,
    m: mNow,
    confirm: ({ title, message, confirm, destructive }) =>
      confirmAlert({ title, message, confirmTitle: confirm, destructive }),
    prompt: ({ title, message, placeholder, confirm }) =>
      prompt({ title, message, placeholder, initialValue: "", confirmText: confirm }),
    alert: (title, message) => void showAlert(title, message),
    change: (input) =>
      runAtomCommand(appAtomRegistry, serverEnvironment.changePlugins, { environmentId, input }),
    refresh: () =>
      runAtomCommand(appAtomRegistry, serverEnvironment.refreshPlugins, {
        environmentId,
        input: { refresh: true },
      }),
    reload: refresh,
    getPending: () => appAtomRegistry.get(pendingAtom),
    setPending: (key) => appAtomRegistry.set(pendingAtom, key),
  });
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
    ...controller,
  };
}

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
