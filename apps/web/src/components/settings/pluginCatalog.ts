import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginCatalogEntry,
  PluginChangeInput,
  PluginSettingsChangeInput,
  PluginSettingsChangeResult,
} from "@t3tools/contracts/pluginCatalog";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { deriveProviderInstanceEntry } from "../../providerInstances";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsPages } from "../plugins/pluginPageSettings";
import { findCatalogPlugin, pluginDisplayText } from "./pluginCatalog.logic";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSettingsScope } from "./SettingsScopeContext";

/** Confirmations and restart notices must distinguish same-named machines just like the picker. */
export function usePluginEnvironment() {
  const { environment } = useSettingsScope();
  const { environments } = useEnvironments();
  if (!environment) return null;
  return { ...environment, label: settingsScopeEnvironmentLabel(environment, environments) };
}

export type PluginResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

/** Turns a finished command into its value or a message written for the user. */
export function useCommandResult() {
  const gt = useGT();
  const m = useMessages();
  return <A, E>(result: AtomCommandResult<A, E>): PluginResult<A> =>
    result._tag === "Success"
      ? { ok: true, value: result.value }
      : {
          ok: false,
          message: isAtomCommandOutcomeUnknown(result)
            ? gt`The connection was interrupted. After reconnecting, check the plugin before trying again.`
            : (errorDisplayMessage(squashAtomCommandFailure(result), m) ??
              gt`The environment request failed.`),
        };
}

const PLUGIN_LIST_INPUT = {};

/** Options come from the running plugin, so one that waits for the user or a restart has none. */
export const isRunning = ({ accountRequest, startsAfterRestart }: PluginCatalogEntry) =>
  !accountRequest && !startsAfterRestart;

/** The plugins on one environment and the changes this connection may make to them. */
export function usePluginCatalog(environmentId: EnvironmentId) {
  const query = useEnvironmentQuery(
    serverEnvironment.pluginCatalog({ environmentId, input: PLUGIN_LIST_INPUT }),
  );
  const providers = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.providers,
  );
  // The server sends an unnamed account's ID; show the name the rest of the app gives it.
  const nameOf = (instanceId: string, name: string) => {
    const provider = providers?.find((entry) => entry.instanceId === instanceId);
    return provider ? deriveProviderInstanceEntry(provider).displayName : name;
  };
  const canChange = useAtomValue(serverEnvironment.changePlugins.permissionAtom(environmentId));
  const canChangeSettings = useAtomValue(
    serverEnvironment.changePluginSettings.permissionAtom(environmentId),
  );
  const refresh = useAtomCommand(serverEnvironment.refreshPlugins, { reportFailure: false });
  const change = useAtomCommand(serverEnvironment.changePlugins, { reportFailure: false });
  const toResult = useCommandResult();
  const [pending, setPending] = useState<string | null>(null);
  const run = async <A, E>(key: string, work: Promise<AtomCommandResult<A, E>>) => {
    setPending(key);
    const result = await work;
    // Another client may already have changed the plugin that this action targeted.
    if (result._tag === "Failure" && !isAtomCommandOutcomeUnknown(result)) query.refresh();
    setPending(null);
    return toResult(result);
  };
  return {
    catalog: query.data && {
      ...query.data,
      registries: query.data.registries.map((registry) => ({
        ...registry,
        name: pluginDisplayText(registry.name),
      })),
      plugins: query.data.plugins.map((plugin) => ({
        ...plugin,
        title: pluginDisplayText(plugin.title),
        description: pluginDisplayText(plugin.description),
        ...(plugin.publisher && { publisher: pluginDisplayText(plugin.publisher) }),
        usedBy: plugin.usedBy.map(({ instanceId, name }) => ({
          instanceId,
          name: nameOf(instanceId, name),
        })),
        ...(plugin.accountRequest && {
          accountRequest: {
            ...plugin.accountRequest,
            ...(plugin.accountRequest.publisher && {
              publisher: pluginDisplayText(plugin.accountRequest.publisher),
            }),
            ...(plugin.accountRequest.registry && {
              registry: pluginDisplayText(plugin.accountRequest.registry),
            }),
            accounts: plugin.accountRequest.accounts.map((name) =>
              pluginDisplayText(nameOf(name, name)),
            ),
            ...(plugin.accountRequest.previous && {
              previous: {
                ...plugin.accountRequest.previous,
                ...(plugin.accountRequest.previous.publisher && {
                  publisher: pluginDisplayText(plugin.accountRequest.previous.publisher),
                }),
              },
            }),
          },
        }),
      })),
    },
    error: query.error,
    retry: query.refresh,
    isLoading: query.isPending,
    canChange,
    canChangeSettings,
    /** The change in flight, so its control can show progress and the others can wait. */
    pending,
    checkForUpdates: () => run("refresh", refresh({ environmentId, input: { refresh: true } })),
    change: (input: PluginChangeInput, key?: string) =>
      run(key ?? input.action, change({ environmentId, input })),
  };
}

/** A plugin's name for page chrome, or null until something on this environment names it. */
export function usePluginTitle(
  environment: EnvironmentPresentation | null,
  pluginId: string,
  source: string | undefined,
) {
  const listed = environment?.serverConfig?.environment.capabilities.pluginCatalog === true;
  const { data } = useEnvironmentQuery(
    environment && listed
      ? serverEnvironment.pluginCatalog({
          environmentId: environment.environmentId,
          input: PLUGIN_LIST_INPUT,
        })
      : null,
  );
  const page = useSettingsPages().find((entry) => entry.pluginId === pluginId);
  return (data && findCatalogPlugin(data, pluginId, source)?.title) ?? page?.title ?? null;
}

type WithoutPlugin<Input> = Input extends unknown ? Omit<Input, "pluginId"> : never;
export type PluginSettingsEdit = WithoutPlugin<PluginSettingsChangeInput>;

/** What one provider plugin declares and has saved. */
export function usePluginSettings(environmentId: EnvironmentId, pluginId: string) {
  // Reading needs the same grant as changing, so a connection without it asks for nothing.
  const canChange = useAtomValue(
    serverEnvironment.changePluginSettings.permissionAtom(environmentId),
  );
  const query = useEnvironmentQuery(
    canChange ? serverEnvironment.pluginSettings({ environmentId, input: { pluginId } }) : null,
  );
  const change = useAtomCommand(serverEnvironment.changePluginSettings, { reportFailure: false });
  const toResult = useCommandResult();
  return {
    settings: query.data,
    error: query.error,
    canChange,
    change: async (edit: PluginSettingsEdit): Promise<PluginResult<PluginSettingsChangeResult>> =>
      toResult(
        await change({ environmentId, input: { ...edit, pluginId } as PluginSettingsChangeInput }),
      ),
  };
}

export interface PluginSearchEntry {
  readonly pluginId: string;
  readonly title: string;
  readonly terms: ReadonlyArray<string>;
  readonly installed: boolean;
}

const NO_ENTRIES: ReadonlyArray<PluginSearchEntry> = [];

/** The plugins one environment has or can install, with the labels of the options they declare. */
const pluginSearchEntriesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<PluginSearchEntry> => {
    const catalog = AsyncResult.getOrElse(
      get(serverEnvironment.pluginCatalog({ environmentId, input: PLUGIN_LIST_INPUT })),
      () => null,
    );
    const canReadSettings = get(serverEnvironment.pluginSettings.permissionAtom(environmentId));
    if (!catalog) return NO_ENTRIES;
    // Two sources can list one plugin; a result opens the listing its page shows by default.
    const pluginIds = new Set(catalog.plugins.map(({ pluginId }) => pluginId));
    return [...pluginIds].flatMap((pluginId) => {
      const plugin = findCatalogPlugin(catalog, pluginId);
      if (!plugin) return [];
      const settings =
        plugin.installed && plugin.hasSettings && isRunning(plugin) && canReadSettings
          ? AsyncResult.getOrElse(
              get(
                serverEnvironment.pluginSettings({
                  environmentId,
                  input: { pluginId: plugin.pluginId },
                }),
              ),
              () => null,
            )
          : null;
      const labels = (settings?.fields ?? []).flatMap((field) =>
        field.type === "list"
          ? [field.label, ...field.fields.map(({ label }) => label)]
          : [field.label],
      );
      return [
        {
          pluginId: plugin.pluginId,
          title: pluginDisplayText(plugin.title),
          terms: [plugin.description, plugin.pluginId, ...labels],
          installed: plugin.installed !== undefined,
        },
      ];
    });
  }).pipe(Atom.withLabel(`web-plugin-search:${environmentId}`)),
);
const noPluginSearchEntriesAtom = Atom.make(NO_ENTRIES);

export function usePluginSearchEntries(environmentId: EnvironmentId | null) {
  return useAtomValue(
    environmentId === null ? noPluginSearchEntriesAtom : pluginSearchEntriesAtom(environmentId),
  );
}
