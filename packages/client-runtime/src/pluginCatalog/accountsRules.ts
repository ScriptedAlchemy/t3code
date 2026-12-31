// pluginAccounts.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type { PluginCatalogEntry, PluginSettings } from "@t3tools/contracts/pluginCatalog";

import type { SettingsSectionBody } from "../pluginRuntime/protocol.ts";

type AccountsBody = Extract<SettingsSectionBody, { readonly _tag: "plugin-accounts" }>;

/** One account on the environment, and whether the plugin could prepare it. */
export interface AccountCandidate {
  readonly instanceId: string;
  readonly name: string;
  /** The server offers the plugin's preparation for this account's driver. */
  readonly prepares: boolean;
  /** An administrator locks this account's preparation. */
  readonly locked: boolean;
}

/** Options come from the running plugin, so one that waits for the user or a restart has none. */
export const pluginRuns = ({ accountRequest, startsAfterRestart }: PluginCatalogEntry) =>
  !accountRequest && !startsAfterRestart;

const named = (instanceId: string, name: string) => ({ instanceId, name: name.slice(0, 256) });

/**
 * The accounts section's data: those using the plugin, and those this connection may connect,
 * which needs the right to change the plugin's options and an account the plugin can prepare.
 */
export function pluginAccountsState(input: {
  readonly plugin: PluginCatalogEntry;
  readonly addsProvider: boolean;
  readonly candidates: ReadonlyArray<AccountCandidate>;
  readonly canChange: boolean;
  readonly settings: PluginSettings | null;
  readonly restartRequired: boolean;
}): AccountsBody {
  const { plugin, canChange, settings } = input;
  const used = new Set<string>(plugin.usedBy.map(({ instanceId }) => instanceId));
  const connectable = canChange
    ? input.candidates.filter(
        (entry) => entry.prepares && !entry.locked && !used.has(entry.instanceId),
      )
    : [];
  const lists =
    settings?.fields.flatMap((field) => (field.type === "list" ? [field.key] : [])) ?? [];
  return {
    _tag: "plugin-accounts",
    addsProvider: input.addsProvider,
    active: plugin.installed?.enabled === true && pluginRuns(plugin),
    canChange,
    needsSetup: lists.length > 0 && lists.every((id) => (settings?.lists[id] ?? []).length === 0),
    restartRequired: input.restartRequired,
    accounts: plugin.usedBy.slice(0, 200).map(({ instanceId, name }) => named(instanceId, name)),
    connectable: connectable.slice(0, 200).map(({ instanceId, name }) => named(instanceId, name)),
  };
}
