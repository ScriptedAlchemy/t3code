import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginCatalog,
  PluginCatalogEntry,
  PluginChangeInput,
} from "@t3tools/contracts/pluginCatalog";
import * as Atom from "effect/reactivity/Atom";
import { type M, type Msg, msg } from "gt-i18n";

import { errorDisplayMessage } from "../errors/index.ts";
import {
  type AtomCommandResult,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "../state/runtime.ts";
import { isOfficialPlugin, pluginDisplayText, pluginSource } from "./index.ts";

/**
 * What is in flight on an environment: a plugin and its action, or the check for updates. The list
 * and a plugin's page share it, so neither offers a change while the other's still runs.
 */
export const pendingPluginChangeAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`pending-plugin-change:${environmentId}`),
  ),
);

/**
 * What the phone apps offer for one plugin. Confirming a new source's access to accounts and
 * replacing the files of an installed version need the review on web or desktop.
 */
export type PluginAction =
  | "install"
  | "update"
  | "enable"
  | "disable"
  | "uninstall"
  | "selectCodeSearch"
  | "clearCodeSearch";

export function pluginCodeSearch(catalog: PluginCatalog, plugin: PluginCatalogEntry) {
  const choice = plugin.intelligence?.find(({ capability }) => capability === "code");
  if (!choice || !plugin.installed) return null;
  return {
    selected: choice.selected,
    overridden: choice.overridden || catalog.overridden[plugin.kind],
    disabled:
      choice.overridden ||
      catalog.overridden[plugin.kind] ||
      (!choice.selected && (!plugin.installed.enabled || !!plugin.installed.unavailable)),
  };
}

export function pluginActions(
  catalog: PluginCatalog,
  plugin: PluginCatalogEntry,
): ReadonlyArray<PluginAction> {
  if (catalog.overridden[plugin.kind]) return [];
  const canFetch =
    plugin.registryId !== undefined &&
    plugin.available !== undefined &&
    plugin.available.problem === undefined;
  if (!plugin.installed) return canFetch ? ["install"] : [];
  return [
    ...(canFetch && plugin.update === "available" ? (["update"] as const) : []),
    plugin.installed.enabled ? "disable" : "enable",
    "uninstall",
  ];
}

export function pluginActionInput(
  action: PluginAction,
  { pluginId, registryId }: PluginCatalogEntry,
): PluginChangeInput | null {
  if (action === "selectCodeSearch" || action === "clearCodeSearch")
    return {
      action: "setIntelligencePlugin",
      pluginId,
      capability: "code",
      selected: action === "selectCodeSearch",
    };
  if (action !== "install" && action !== "update") return { action, pluginId };
  return registryId === undefined ? null : { action: "install", registryId, pluginId };
}

export interface PluginStatus {
  readonly text: string | Msg;
  readonly tone: "muted" | "warning" | "danger" | "action";
}

/** The one thing worth knowing about a plugin in a list. */
function pluginStatus(plugin: PluginCatalogEntry): PluginStatus | null {
  const { installed } = plugin;
  if (!installed) return null;
  if (installed.unavailable) return { text: msg("Unavailable"), tone: "danger" };
  if (plugin.accountRequest) return { text: msg("Needs confirmation"), tone: "warning" };
  if (!installed.enabled) return { text: msg("Disabled"), tone: "muted" };
  if (plugin.startsAfterRestart) return { text: msg("Starts after a restart"), tone: "muted" };
  if (plugin.update === "digest-changed") return { text: msg("Files changed"), tone: "warning" };
  if (plugin.update === "available") return { text: msg("Update available"), tone: "action" };
  return null;
}

/** A plugin's row in the phone apps' lists: what is off about it, else what it does. */
export function pluginRow(catalog: PluginCatalog, plugin: PluginCatalogEntry, canChange: boolean) {
  const action = canChange
    ? pluginActions(catalog, plugin).find((item) => item === "install" || item === "update")
    : undefined;
  const problem = plugin.installed ? undefined : plugin.available?.problem;
  const status = pluginStatus(plugin);
  const shown = status?.tone === "action" && action === "update" ? null : status;
  return {
    action,
    text:
      shown?.text ??
      (problem === undefined
        ? plugin.description || plugin.installed?.releaseId || ""
        : pluginDisplayText(problem)),
    danger: shown?.tone === "danger",
  };
}

/** What stands in a plugin's way, and where to settle what the phone apps cannot. */
export function pluginNotes(
  catalog: PluginCatalog,
  plugin: PluginCatalogEntry,
  environment: string,
): ReadonlyArray<{ readonly text: string | Msg; readonly tone: "warning" | "danger" }> {
  const { installed, available } = plugin;
  const notes: { text: string | Msg; tone: "warning" | "danger" }[] = [];
  if (installed?.unavailable) {
    notes.push({ text: pluginDisplayText(installed.unavailable), tone: "danger" });
  }
  if (plugin.accountRequest) {
    notes.push({
      text: msg(
        "This plugin comes from a new source and wants to use your accounts. Review it in Settings → Plugins on web or desktop.",
      ),
      tone: "warning",
    });
  }
  if (available?.problem && available.digest !== installed?.digest) {
    notes.push({ text: pluginDisplayText(available.problem), tone: "warning" });
  } else if (plugin.update === "digest-changed") {
    notes.push({
      text: msg(
        "The source now offers different files under the version you installed. Review them in Settings → Plugins on web or desktop.",
      ),
      tone: "warning",
    });
  }
  if (catalog.overridden[plugin.kind]) {
    notes.push({
      text: msg`The plugins on ${{ environment }} are set outside T3 Code, so they can't be changed here.`,
      tone: "warning",
    });
  }
  return notes;
}

export interface PluginConfirmation {
  readonly title: string | Msg;
  readonly lines: ReadonlyArray<string | Msg>;
  readonly confirm: string | Msg;
  readonly destructive: boolean;
}

/** What to ask before an action, or null when it is safe to just do. */
export function pluginConfirmation(
  action: PluginAction,
  catalog: PluginCatalog,
  plugin: PluginCatalogEntry,
  environment: string,
): PluginConfirmation | null {
  const accounts =
    plugin.usedBy.length === 0
      ? []
      : [
          msg("These accounts will stop working. Their settings are kept."),
          plugin.usedBy.map(({ name }) => name).join(", "),
        ];
  switch (action) {
    case "install": {
      const publisher = plugin.publisher ?? plugin.pluginId;
      const source = pluginSource(catalog, plugin) ?? "";
      return {
        title: msg`Install ${{ plugin: plugin.title }}?`,
        lines: isOfficialPlugin(catalog, plugin)
          ? [
              msg`Published by ${{ publisher }}. Source: ${{ source }}. The plugin runs with full access to ${{ environment }}.`,
            ]
          : [
              msg`By ${{ publisher }}`,
              source,
              msg`T3 Code does not review this plugin. It runs with full access to ${{ environment }}, so install it only if you trust the publisher.`,
            ],
        confirm: msg({ context: "verb, installs a plugin" })`Install`,
        destructive: false,
      };
    }
    case "disable":
      return accounts.length === 0
        ? null
        : {
            title: msg`Disable ${{ plugin: plugin.title }}?`,
            lines: accounts,
            confirm: msg("Disable"),
            destructive: false,
          };
    case "uninstall":
      return {
        title: msg`Uninstall ${{ plugin: plugin.title }}?`,
        lines: [
          ...accounts,
          msg`This deletes the plugin from ${{ environment }}. Rolling back can't restore it.`,
          ...(plugin.kind === "feature"
            ? [msg("T3 Code also forgets what you allowed it to do. Data it saved stays.")]
            : []),
        ],
        confirm: msg("Uninstall"),
        destructive: true,
      };
    default:
      return null;
  }
}

/** Why a plugin command did not finish, written for the user, or null when it did. */
export function pluginCommandProblem<A, E>(result: AtomCommandResult<A, E>, m: M): string | null {
  if (result._tag === "Success") return null;
  return isAtomCommandOutcomeUnknown(result)
    ? m(
        msg(
          "The connection was interrupted. After reconnecting, check the plugin before trying again.",
        ),
      )
    : (errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("The environment request failed.")));
}
