import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { maySendPluginChange, rereadsAfterFailedChange } from "./changeRules.ts";
import type {
  PluginCatalog,
  PluginCatalogEntry,
  PluginChangeInput,
  PluginChangeResult,
  PluginKind,
  PluginRegistryStatus,
} from "@t3tools/contracts/pluginCatalog";
import { looksLikeAnotherName } from "@t3tools/shared/displayText";
import * as Atom from "effect/reactivity/Atom";
import { type M, type Msg, msg } from "gt-i18n";

import { errorDisplayMessage } from "../errors/index.ts";
import {
  type AtomCommandResult,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "../state/runtime.ts";
import {
  isOfficialPlugin,
  isProviderReleaseUrl,
  pluginDisplayText,
  pluginSource,
} from "./index.ts";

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

/** A change to one plugin. Every client offers each one behind the same checks. */
export type PluginAction =
  | "install"
  | "update"
  | "replaceFiles"
  | "enable"
  | "disable"
  | "uninstall"
  | "allowAccounts"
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

/** What a plugin can take. Web and desktop show these locked while the catalog is overridden. */
export function pluginChanges(plugin: PluginCatalogEntry): ReadonlyArray<PluginAction> {
  const canFetch =
    plugin.registryId !== undefined &&
    plugin.available !== undefined &&
    plugin.available.problem === undefined;
  if (!plugin.installed) return canFetch ? ["install"] : [];
  return [
    ...(canFetch && plugin.update === "available" ? (["update"] as const) : []),
    ...(canFetch && plugin.update === "digest-changed" ? (["replaceFiles"] as const) : []),
    plugin.installed.enabled ? "disable" : "enable",
    "uninstall",
    ...(plugin.accountRequest ? (["allowAccounts"] as const) : []),
  ];
}

/** What a client may start now: nothing while an environment variable sets the plugins. */
export function pluginActions(
  catalog: PluginCatalog,
  plugin: PluginCatalogEntry,
): ReadonlyArray<PluginAction> {
  return catalog.overridden[plugin.kind] ? [] : pluginChanges(plugin);
}

export function pluginActionInput(
  action: PluginAction,
  { pluginId, registryId, accountRequest }: PluginCatalogEntry,
): PluginChangeInput | null {
  switch (action) {
    case "selectCodeSearch":
    case "clearCodeSearch":
      return {
        action: "setIntelligencePlugin",
        pluginId,
        capability: "code",
        selected: action === "selectCodeSearch",
      };
    // The server checks this against the request it showed, so a newer source is not allowed.
    case "allowAccounts":
      return accountRequest ? { action, pluginId, source: accountRequest.source } : null;
    case "install":
    case "update":
    case "replaceFiles":
      return registryId === undefined ? null : { action: "install", registryId, pluginId };
    default:
      return { action, pluginId };
  }
}

/** Which rollbacks the catalog offers, by plugin kind. */
export const pluginRollbackKinds = (catalog: PluginCatalog): ReadonlyArray<PluginKind> =>
  (["provider", "feature"] as const).filter((kind) => catalog.canRollback[kind]);

/** What a client may do with one plugin source. */
export const pluginSourceChanges = (registry: PluginRegistryStatus) => ({
  remove: !registry.readOnly && !registry.official,
  toggle: !registry.readOnly,
});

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

/** What stands in a plugin's way. An account request has its own disclosure. */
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
  if (available?.problem && available.digest !== installed?.digest) {
    notes.push({ text: pluginDisplayText(available.problem), tone: "warning" });
  } else if (plugin.update === "digest-changed") {
    notes.push({
      text: msg(
        "The source now offers different files under the version you installed. Your copy has not changed.",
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
    case "replaceFiles": {
      const source = pluginSource(catalog, plugin) ?? "";
      return {
        title: msg`Replace ${{ plugin: plugin.title }}?`,
        lines: [
          msg`${{ source }} changed the files of a version you already installed. Publishers normally release a new version instead. Continue only if you know why they changed.`,
        ],
        confirm: msg("Replace files"),
        destructive: true,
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

type AccountRequest = NonNullable<PluginCatalogEntry["accountRequest"]>;
type RequestSource = Pick<AccountRequest, "origin" | "publisher" | "url">;

/** One line of a disclosure. `strong` lines are the ones to check before agreeing. */
export interface PluginDisclosureLine {
  readonly text: string | Msg;
  readonly strong: boolean;
}

/** Where a copy of a plugin came from, as every client lists it. */
export function pluginSourceFacts(
  { origin, publisher, url }: RequestSource,
  registry?: string,
): ReadonlyArray<PluginDisclosureLine> {
  const lines: PluginDisclosureLine[] = [];
  if (url) lines.push({ text: url, strong: true });
  else if (origin === "local")
    lines.push({ text: msg("Installed from a local copy."), strong: false });
  else if (origin === "unknown")
    lines.push({ text: msg("T3 Code cannot tell where this copy came from."), strong: false });
  if (publisher) lines.push({ text: msg`Publisher: ${{ publisher }}`, strong: false });
  if (registry) lines.push({ text: msg`Name of the registry: ${{ registry }}`, strong: false });
  if ([publisher, registry].some((name) => name && looksLikeAnotherName(name)))
    lines.push({
      text: msg(
        "A name here uses letters from another alphabet that look like others. Check the address.",
      ),
      strong: true,
    });
  return lines;
}

/** What a user must see before letting a plugin from a new source use their accounts. */
export function accountRequestDisclosure(
  request: AccountRequest,
  environment: string,
): ReadonlyArray<PluginDisclosureLine> {
  const { previous } = request;
  const names = request.accounts.join(", ");
  return [
    { text: msg("This plugin comes from a new source"), strong: true },
    {
      text: msg`T3 Code does not run it or give it your existing accounts until you allow it. Its code then runs in T3 Code on ${{ environment }} with full access.`,
      strong: false,
    },
    ...pluginSourceFacts(request, request.registry),
    ...(previous
      ? [
          { text: msg("Before, this plugin came from:"), strong: false },
          ...(previous.origin === "local" && request.origin === "local"
            ? [{ text: msg("A local copy with other files."), strong: false }]
            : pluginSourceFacts(previous)),
        ]
      : []),
    ...(names ? [{ text: msg`Accounts: ${{ names }}`, strong: false }] : []),
  ];
}

type RollbackTarget = NonNullable<PluginChangeResult["rollback"]>;
type RollbackRelease = { readonly releaseId: string; readonly enabled: boolean };

export interface PluginRollbackRow {
  readonly pluginId: string;
  readonly title: string;
  readonly before: RollbackRelease | undefined;
  readonly after: RollbackRelease | undefined;
  readonly filesChanged: boolean;
  /** Accounts that stop working because the rollback disables their plugin. */
  readonly accounts: ReadonlyArray<string>;
}

/** What a rollback of one kind changes, or null when there is nothing to roll back. */
export function pluginRollbackPreview(kind: PluginKind, result: PluginChangeResult) {
  const target: RollbackTarget | undefined = result.rollback;
  if (!target) return null;
  const current = result.plugins.filter((plugin) => plugin.kind === kind && plugin.installed);
  const ids = new Set([...current, ...target.plugins].map(({ pluginId }) => pluginId));
  const rows: PluginRollbackRow[] = [];
  for (const id of ids) {
    const plugin = current.find((item) => item.pluginId === id);
    const before = plugin?.installed;
    const after = target.plugins.find((item) => item.pluginId === id);
    const sameRelease = before?.releaseId === after?.releaseId;
    if (sameRelease && before?.enabled === after?.enabled && before?.digest === after?.digest)
      continue;
    rows.push({
      pluginId: id,
      title: plugin?.title ?? id,
      before,
      after,
      filesChanged: sameRelease && before?.digest !== after?.digest,
      accounts:
        plugin && before?.enabled && !after?.enabled ? plugin.usedBy.map(({ name }) => name) : [],
    });
  }
  const selected = (items: ReadonlyArray<{ id: string; selected: boolean }> | undefined) =>
    items?.find((item) => item.selected)?.id;
  const editor = selected(current.flatMap((plugin) => plugin.composerEditors ?? []));
  const footer = selected(current.flatMap((plugin) => plugin.composerFooters ?? []));
  return {
    revision: target.revision,
    rows,
    editor:
      editor === target.selectedEditor ? null : { before: editor, after: target.selectedEditor },
    footer:
      footer === target.selectedReplacement
        ? null
        : { before: footer, after: target.selectedReplacement },
  };
}

export const describeRollbackRelease = (release: RollbackRelease | undefined, m: M) =>
  release
    ? [release.releaseId, release.enabled ? m(msg("Enabled")) : m(msg("Disabled"))].join(" · ")
    : m(msg("Not installed"));

function rollbackConfirmation(
  kind: PluginKind,
  preview: NonNullable<ReturnType<typeof pluginRollbackPreview>>,
  environment: string,
  m: M,
): PluginConfirmation {
  const arrow = (before: string, after: string) => `${before} → ${after}`;
  const composer = (value: string | undefined) => value ?? m(msg("Default"));
  return {
    title: kind === "provider" ? msg("Roll back provider plugins?") : msg("Roll back app plugins?"),
    lines: [
      msg`This undoes the last change on ${{ environment }}, such as an install or an update. It can't restore an uninstalled plugin.`,
      ...preview.rows.map((row) =>
        [
          `${row.title}: ${arrow(describeRollbackRelease(row.before, m), describeRollbackRelease(row.after, m))}`,
          ...(row.filesChanged ? [m(msg("Files changed"))] : []),
          ...(row.accounts.length
            ? [
                m(msg("These accounts will stop working. Their settings are kept.")),
                row.accounts.join(", "),
              ]
            : []),
        ].join("\n"),
      ),
      ...(preview.editor
        ? [
            `${m(msg("Composer"))}: ${arrow(composer(preview.editor.before), composer(preview.editor.after))}`,
          ]
        : []),
      ...(preview.footer
        ? [
            `${m(msg("Composer footer"))}: ${arrow(composer(preview.footer.before), composer(preview.footer.after))}`,
          ]
        : []),
    ],
    confirm: msg("Roll back"),
    destructive: false,
  };
}

/** What to ask before removing a source. */
function sourceRemovalConfirmation(
  catalog: PluginCatalog,
  registry: PluginRegistryStatus,
): PluginConfirmation {
  const installed = catalog.plugins.some(
    (plugin) => plugin.installed && plugin.registryId === registry.id,
  );
  return {
    title: msg`Remove ${{ source: registry.name }}?`,
    lines: [
      registry.url,
      installed
        ? msg("Plugins you installed from it keep working, but they stop getting updates.")
        : msg("Its plugins no longer appear here. You can add it again later."),
    ],
    confirm: msg("Remove"),
    destructive: false,
  };
}

/** How a client asks, tells and sends, so every client runs plugin changes the same way. */
export interface PluginControllerHost<E> {
  readonly environment: string;
  readonly m: M;
  readonly confirm: (question: {
    readonly title: string;
    readonly message: string;
    readonly confirm: string;
    readonly destructive: boolean;
  }) => Promise<boolean>;
  /** Resolves the entered text, or undefined when cancelled. */
  readonly prompt: (question: {
    readonly title: string;
    readonly message: string;
    readonly placeholder: string;
    readonly confirm: string;
  }) => Promise<string | undefined>;
  readonly alert: (title: string, message: string) => void;
  readonly change: (input: PluginChangeInput) => Promise<AtomCommandResult<PluginChangeResult, E>>;
  readonly refresh: () => Promise<AtomCommandResult<unknown, E>>;
  /** Reads the catalog again after a change another client may have overtaken. */
  readonly reload: () => void;
  readonly getPending: () => string | null;
  readonly setPending: (key: string | null) => void;
}

/** A dialog API that answers through callbacks, as apps/mobile's Dialog does. */
export interface CallbackDialogs {
  readonly confirm: (request: {
    readonly title: string;
    readonly message: string;
    readonly confirmText: string;
    readonly destructive: boolean;
    readonly onConfirm: () => void;
    readonly onCancel: () => void;
  }) => unknown;
  readonly prompt: (request: {
    readonly title: string;
    readonly message: string;
    readonly placeholder: string;
    readonly initialValue: string;
    readonly confirmText: string;
    readonly onConfirm: (value: string) => void;
    readonly onCancel: () => void;
  }) => unknown;
  readonly alert: (title: string, message: string) => void;
}

/**
 * Turns callback dialogs into the controller's questions. Each settles on its first answer: Android
 * reports Back, a tap outside and a replacing dialog as Cancel, and a late button must not count.
 */
export function callbackPluginDialogs(
  dialog: CallbackDialogs,
): Pick<PluginControllerHost<unknown>, "confirm" | "prompt" | "alert"> {
  const answer = <T>(open: (settle: (value: T) => void) => void) =>
    new Promise<T>((resolve) => {
      let waiting = true;
      open((value) => {
        if (!waiting) return;
        waiting = false;
        resolve(value);
      });
    });
  return {
    confirm: ({ title, message, confirm, destructive }) =>
      answer<boolean>((settle) => {
        dialog.confirm({
          title,
          message,
          confirmText: confirm,
          destructive,
          onConfirm: () => settle(true),
          onCancel: () => settle(false),
        });
      }),
    prompt: ({ title, message, placeholder, confirm }) =>
      answer<string | undefined>((settle) => {
        dialog.prompt({
          title,
          message,
          placeholder,
          initialValue: "",
          confirmText: confirm,
          onConfirm: settle,
          onCancel: () => settle(undefined),
        });
      }),
    alert: dialog.alert,
  };
}

export const pluginActionKey = (action: PluginAction, plugin: PluginCatalogEntry) =>
  `${action}:${plugin.registryId ?? ""}:${plugin.pluginId}`;

/** Plugin and source changes behind the confirmations web and desktop show. */
export function pluginController<E>(host: PluginControllerHost<E>) {
  const { m, environment } = host;
  const ask = (question: PluginConfirmation) =>
    host.confirm({
      title: m(question.title),
      message: question.lines
        .map((line) => m(line))
        .filter((line) => line !== "")
        .join("\n\n"),
      confirm: m(question.confirm),
      destructive: question.destructive,
    });
  const fail = (title: string | Msg, problem: string) =>
    host.alert(m(title), [environment, problem].join(" · "));
  /** Runs one change unless another is in flight, and reports how it ended. */
  const run = async <A>(
    key: string,
    failed: string | Msg,
    work: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<A | null> => {
    // A confirmation can be answered after another change began.
    if (!maySendPluginChange(host.getPending())) return null;
    host.setPending(key);
    let result: AtomCommandResult<A, E>;
    try {
      result = await work();
    } finally {
      host.setPending(null);
    }
    if (result._tag === "Success") return result.value;
    // A refusal can mean another client changed the plugin first.
    if (rereadsAfterFailedChange(true, () => isAtomCommandOutcomeUnknown(result))) host.reload();
    fail(failed, pluginCommandProblem(result, m) ?? "");
    return null;
  };
  const send = async (key: string, input: PluginChangeInput) => {
    const value = await run(key, msg("Could not change plugins"), () => host.change(input));
    if (value?.notice)
      host.alert(m(msg("Project intelligence")), [environment, value.notice].join(" · "));
    return value;
  };

  const addPlugin = async (url: string) => {
    const confirmed = await ask({
      title: msg("Install this plugin?"),
      lines: [
        url,
        msg`T3 Code does not review this plugin. It runs with full access to ${{ environment }}, so install it only if you trust the publisher.`,
      ],
      confirm: msg("Install plugin"),
      destructive: false,
    });
    return confirmed && (await send("addUrl", { action: "addUrl", url })) !== null;
  };

  return {
    /** Asks what the action needs, then sends it. Resolves whether it finished. */
    perform: async (action: PluginAction, catalog: PluginCatalog, plugin: PluginCatalogEntry) => {
      const allowed =
        action === "selectCodeSearch" || action === "clearCodeSearch"
          ? pluginCodeSearch(catalog, plugin)?.disabled === false
          : pluginActions(catalog, plugin).includes(action);
      if (!allowed || host.getPending() !== null) return false;
      const input = pluginActionInput(action, plugin);
      if (input === null) return false;
      const question = pluginConfirmation(action, catalog, plugin, environment);
      if (question !== null && !(await ask(question))) return false;
      return (await send(pluginActionKey(action, plugin), input)) !== null;
    },
    /**
     * Makes one of the plugin's composer editors or footers the one the composer uses, or clears
     * it. A disabled plugin's part can be cleared but not chosen, as on web.
     */
    setComposerPart: async (
      plugin: PluginCatalogEntry,
      part: "editor" | "footer",
      id: string,
      selected: boolean,
    ) => {
      const parts = part === "editor" ? plugin.composerEditors : plugin.composerFooters;
      const entry = parts?.find((candidate) => candidate.id === id);
      if (!plugin.installed || entry === undefined) return false;
      if ((selected && !plugin.installed.enabled) || host.getPending() !== null) return false;
      const value = selected ? entry.id : null;
      const input: PluginChangeInput =
        part === "editor"
          ? { action: "setComposerEditor", id: value }
          : { action: "setComposerFooter", id: value };
      return (await send(`composer-${part}:${plugin.pluginId}`, input)) !== null;
    },
    checkForUpdates: async () =>
      (await run("refresh", msg("Could not check for updates"), host.refresh)) !== null,
    rollback: async (catalog: PluginCatalog, kind: PluginKind) => {
      if (!pluginRollbackKinds(catalog).includes(kind) || catalog.overridden[kind]) return false;
      const result = await run(`rollback:${kind}`, msg("Could not change plugins"), () =>
        host.change({ action: "previewRollback", kind }),
      );
      const preview = result && pluginRollbackPreview(kind, result);
      if (!preview || !(await ask(rollbackConfirmation(kind, preview, environment, m))))
        return false;
      return (
        (await send(`rollback:${kind}`, {
          action: "rollback",
          kind,
          revision: preview.revision,
        })) !== null
      );
    },
    /** Lists a registry after showing what it offers, or installs one plugin by its address. */
    addSource: async (catalog: PluginCatalog) => {
      const registryOnly = catalog.overridden.provider;
      const entered = await host.prompt({
        title: m(msg("Add a plugin source")),
        message: registryOnly
          ? m(
              msg(
                "Paste the address of a source. Provider plugins are set outside T3 Code, so you can't install one by its address.",
              ),
            )
          : m(
              msg`Paste the address of a source to list its plugins on ${{ environment }}, or a provider.json address to install one plugin.`,
            ),
        placeholder: "https://example.com/registry.json",
        confirm: m(msg("Continue")),
      });
      const url = entered?.trim();
      if (!url) return false;
      if (isProviderReleaseUrl(url)) {
        if (registryOnly) {
          fail(
            msg("Could not change plugins"),
            m(
              msg(
                "Provider plugins are set outside T3 Code, so you can't install one by its address.",
              ),
            ),
          );
          return false;
        }
        return addPlugin(url);
      }
      if (host.getPending() !== null) return false;
      host.setPending("previewRegistry");
      let result: AtomCommandResult<PluginChangeResult, E>;
      try {
        result = await host.change({ action: "previewRegistry", url });
      } finally {
        host.setPending(null);
      }
      if (result._tag !== "Success" || !result.value.preview) {
        const problem =
          pluginCommandProblem(result, m) ?? m(msg("The environment request failed."));
        if (registryOnly) {
          fail(msg("Could not change plugins"), problem);
          return false;
        }
        const instead = await host.confirm({
          title: m(msg("Could not change plugins")),
          message: [environment, problem].join(" · "),
          confirm: m(msg("Install it as one plugin instead")),
          destructive: false,
        });
        return instead && addPlugin(url);
      }
      const { preview } = result.value;
      const confirmed = await ask({
        title: msg`Add ${{ source: pluginDisplayText(preview.name) }}?`,
        lines: [
          preview.url,
          msg(
            "T3 Code does not review plugins from this source. Adding it doesn't install anything.",
          ),
          preview.plugins.length === 0
            ? msg("This source doesn't list any plugins yet.")
            : preview.plugins.map((plugin) => pluginDisplayText(plugin.title)).join("\n"),
        ],
        confirm: msg("Add source"),
        destructive: false,
      });
      return (
        confirmed &&
        (await send("addRegistry", { action: "addRegistry", url: preview.url })) !== null
      );
    },
    removeSource: async (catalog: PluginCatalog, registry: PluginRegistryStatus) => {
      if (!pluginSourceChanges(registry).remove) return false;
      if (!(await ask(sourceRemovalConfirmation(catalog, registry)))) return false;
      return (
        (await send(`source:${registry.id}`, { action: "removeRegistry", id: registry.id })) !==
        null
      );
    },
    setSourceEnabled: async (registry: PluginRegistryStatus, enabled: boolean) =>
      pluginSourceChanges(registry).toggle &&
      (await send(`source:${registry.id}`, {
        action: "setRegistryEnabled",
        id: registry.id,
        enabled,
      })) !== null,
  };
}

export type PluginController = ReturnType<typeof pluginController>;
