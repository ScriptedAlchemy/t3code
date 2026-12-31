import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { displayPluginCatalog } from "@t3tools/client-runtime/pluginCatalog";
import {
  pendingPluginChangeAtom,
  pluginCommandProblem,
  pluginController,
} from "@t3tools/client-runtime/pluginCatalog/actions";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useContext } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const PLUGIN_LIST_INPUT = {};

/** The plugins on one environment and what this connection may do with them. */
export function usePlugins(environmentId: EnvironmentId, environment: string) {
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
  const registry = useContext(RegistryContext);
  const pendingAtom = pendingPluginChangeAtom(environmentId);
  const pending = useAtomValue(pendingAtom);
  const controller = pluginController({
    environment,
    m,
    confirm: ({ title, message, confirm, destructive }) =>
      new Promise<boolean>((resolve) => {
        void Dialog.confirm({
          title,
          message,
          confirmText: confirm,
          destructive,
          onConfirm: () => resolve(true),
          onCancel: () => resolve(false),
        });
      }),
    prompt: ({ title, message, placeholder, confirm }) =>
      new Promise<string | undefined>((resolve) => {
        void Dialog.prompt({
          title,
          message,
          placeholder,
          initialValue: "",
          confirmText: confirm,
          onConfirm: resolve,
          onCancel: () => resolve(undefined),
        });
      }),
    alert: (title, message) => Dialog.alert(title, message),
    change: (input) => changePlugins({ environmentId, input }),
    refresh: () => refreshPlugins({ environmentId, input: { refresh: true } }),
    reload: query.refresh,
    getPending: () => registry.get(pendingAtom),
    setPending: (key) => registry.set(pendingAtom, key),
  });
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
    ...controller,
  };
}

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
