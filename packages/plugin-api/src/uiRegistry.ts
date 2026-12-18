import { uiCommandShortcutKey } from "./uiCommandMetadata.ts";
import type { RegisteredUiCommand } from "./uiCommands.ts";
import { prepareComposerIntent, type ComposerPreparationResult } from "./uiIntent.ts";
import {
  selectSidebarCollection,
  type SidebarCollectionInput,
  type SidebarCollectionPolicy,
  type SidebarCollectionResult,
} from "./uiCollections.ts";
import { compileBrowserOriginPolicy } from "./uiMetadata.ts";
import type { ComponentType } from "react";
import {
  PluginContextRecord,
  type ExtensionContextRecord,
  type PluginContextScope,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  decodePreparedPluginContext,
  freezeContextData,
  pluginContextScopeMatches,
  type ComposerContextFailure,
  type ComposerContextPreparation,
} from "./composerContext.ts";

import type { BrowserSurfaceProps } from "./browser.ts";
import type { WorkspacePanelProps } from "./workspace.ts";
import type { RegisteredUiView } from "./uiViews.ts";

import type {
  PluginPageProps,
  PluginSearch,
  ComposerIntent,
  ComposerSurfaceProps,
  PullRequestCodeViewProps,
  ComposerValidationResult,
  UiContribution,
} from "./ui.ts";
import {
  decodeUiPluginSelection,
  uiContributionId,
  validateUiPluginIdentity,
  type PluginSettingField,
  type UiContributionDeclaration,
  type UiPluginRelease,
  type UiPluginSelection,
} from "./uiRelease.ts";

/** Why a plugin's contribution is unavailable, in terms a host can translate without parsing messages. */
export type UiUnavailableReason =
  | "definition-unavailable"
  | "dependency-cycle"
  | "ambiguous-service"
  | "missing-service"
  | "unavailable-provider"
  | "acquisition-failed";

export interface UiDiagnostic {
  readonly pluginId: string;
  readonly contributionId?: string;
  readonly stage: "load" | "activation" | "render" | "validation" | "cleanup";
  readonly message: string;
  readonly unavailable?: UiUnavailableReason;
}

export interface RegisteredUiComponent {
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly instanceId: number;
  readonly Component: ComponentType<ComposerSurfaceProps>;
}

export interface RegisteredBrowserComponent {
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly instanceId: number;
  readonly Component: ComponentType<BrowserSurfaceProps>;
}

export interface RegisteredPullRequestCodeView {
  readonly id: string;
  readonly label: string;
  readonly instanceId: number;
  readonly Component: ComponentType<PullRequestCodeViewProps>;
}

export interface RegisteredPluginPage {
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly instanceId: number;
  readonly kind: "navigation.page" | "settings.page";
  readonly title: string;
  readonly searchTerms: ReadonlyArray<string>;
  readonly fields: ReadonlyArray<PluginSettingField>;
  readonly Component: ComponentType<PluginPageProps>;
}

export interface RegisteredPluginSearch {
  readonly id: string;
  readonly instanceId: number;
  readonly identity: FeaturePluginIdentity;
  readonly search: PluginSearch;
}

export interface ComposerUiRegistrySnapshot {
  readonly sidebarCollections: ReadonlyArray<SidebarCollectionPolicy>;
  readonly views: ReadonlyArray<RegisteredUiView>;
  readonly commands: ReadonlyArray<RegisteredUiCommand>;
  readonly searchSources: ReadonlyArray<RegisteredPluginSearch>;
  readonly pages: ReadonlyArray<RegisteredPluginPage>;
  readonly workspacePanels: ReadonlyArray<RegisteredWorkspacePanel>;
  readonly pullRequestCodeViews: ReadonlyArray<RegisteredPullRequestCodeView>;
  readonly browserMenu: ReadonlyArray<RegisteredBrowserComponent>;
  readonly browserPanels: ReadonlyArray<RegisteredBrowserComponent>;
  readonly browserToolbar: ReadonlyArray<RegisteredBrowserComponent>;
  readonly toolbar: ReadonlyArray<RegisteredUiComponent>;
  readonly decorators: ReadonlyArray<RegisteredUiComponent>;
  readonly replacement: RegisteredUiComponent | null;
  readonly editor: RegisteredUiComponent | null;
  readonly layout: RegisteredUiComponent | null;
  readonly missingRequiredValidators: ReadonlyArray<string>;
  readonly diagnostics: ReadonlyArray<UiDiagnostic>;
  readonly disposed: boolean;
}

export interface RegisteredWorkspacePanel {
  readonly followActiveThread?: true;
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly instanceId: number;
  readonly title: string;
  readonly Component: ComponentType<WorkspacePanelProps>;
}

export interface ComposerUiRegistry {
  readonly selectSidebarCollection: (input: SidebarCollectionInput) => SidebarCollectionResult;
  /** Narrows host-initiated preview requests using the distribution's selected release declarations. */
  readonly deniesPreviewNavigation: (url: string) => boolean;
  readonly register: (release: UiPluginRelease, module: unknown) => () => void;
  readonly markUnavailable: (
    pluginId: string,
    error: unknown,
    reason?: UiUnavailableReason,
  ) => void;
  readonly reportRenderFailure: (contributionId: string, error: unknown) => void;
  readonly getSnapshot: () => ComposerUiRegistrySnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly validate: (intent: ComposerIntent) => ComposerValidationResult;
  readonly prepare: (intent: ComposerIntent) => ComposerPreparationResult;
  readonly inspectContext: (
    records: ReadonlyArray<ExtensionContextRecord>,
    scope: PluginContextScope,
  ) => ComposerContextFailure | null;
  readonly prepareContext: (
    records: ReadonlyArray<ExtensionContextRecord>,
    scope: PluginContextScope,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ) => Promise<ComposerContextPreparation>;
  readonly dispose: () => void;
}

interface PlannedContribution {
  readonly id: string;
  readonly release: UiPluginRelease;
  readonly declaration: UiContributionDeclaration;
}

interface Registration {
  readonly instanceId: number;
  readonly contributions: ReadonlyMap<string, UiContribution>;
  /** Whether cleanup recorded diagnostics that need publishing. */
  readonly cleanup: () => boolean;
}

function orderContributions(selection: UiPluginSelection): ReadonlyArray<PlannedContribution> {
  const declared = selection.plugins.flatMap(({ enabled, release }) =>
    release.contributions.map((declaration) => ({
      id: uiContributionId(release.pluginId, declaration.localId),
      release,
      declaration,
      enabled,
    })),
  );
  const byId = new Map(declared.map((entry) => [entry.id, entry]));
  const entries = declared.filter((entry) => entry.enabled);
  const edges = new Map(entries.map((entry) => [entry.id, new Set<string>()]));
  const indegree = new Map(entries.map((entry) => [entry.id, 0]));
  const addEdge = (from: string, to: string) => {
    const source = byId.get(from);
    const target = byId.get(to);
    if (!source || !target)
      throw new Error(`Unknown UI contribution ordering dependency '${!source ? from : to}'.`);
    if (source.declaration.kind !== target.declaration.kind)
      throw new Error("UI contribution ordering dependencies must have the same kind.");
    if (
      "surface" in source.declaration &&
      "surface" in target.declaration &&
      source.declaration.surface !== target.declaration.surface
    )
      throw new Error("UI view ordering dependencies must have the same surface.");
    if (!source.enabled || !target.enabled) return;
    const outgoing = edges.get(from)!;
    if (!outgoing.has(to)) {
      outgoing.add(to);
      indegree.set(to, indegree.get(to)! + 1);
    }
  };
  for (const entry of entries) {
    for (const before of entry.declaration.before ?? []) addEdge(entry.id, before);
    for (const after of entry.declaration.after ?? []) addEdge(after, entry.id);
  }
  const compare = (a: PlannedContribution, b: PlannedContribution) =>
    a.declaration.order - b.declaration.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const available = entries.filter((entry) => indegree.get(entry.id) === 0).sort(compare);
  const ordered: PlannedContribution[] = [];
  while (available.length > 0) {
    const current = available.shift()!;
    ordered.push(current);
    for (const next of edges.get(current.id)!) {
      const remaining = indegree.get(next)! - 1;
      indegree.set(next, remaining);
      if (remaining === 0) available.push(byId.get(next)!);
    }
    available.sort(compare);
  }
  if (ordered.length !== entries.length)
    throw new Error("UI contribution ordering contains a cycle.");
  return Object.freeze(ordered);
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const allow = Object.freeze({ decision: "allow" } as const);
const isPluginContextRecord = Schema.is(PluginContextRecord);

let nextUiInstanceId = 0;

export function createComposerUiRegistry(input: UiPluginSelection): ComposerUiRegistry {
  const selection = decodeUiPluginSelection(input);
  const planned = orderContributions(selection);
  const intentFields = new Map<string, string>();
  let sidebarOrderOwner: string | undefined;
  for (const { id, declaration } of planned) {
    if (declaration.kind === "sidebar.collection") {
      if (new Set(declaration.fields).size !== declaration.fields.length)
        throw new Error("A sidebar collection policy declares a field more than once.");
      if (declaration.fields.includes("order")) {
        if (sidebarOrderOwner !== undefined)
          throw new Error(`Sidebar policies '${sidebarOrderOwner}' and '${id}' both own ordering.`);
        sidebarOrderOwner = id;
      }
    }
    if (declaration.kind !== "composer.intent.prepare") continue;
    for (const field of declaration.fields) {
      const owner = intentFields.get(field);
      if (owner)
        throw new Error(`Composer preparation '${owner}' and '${id}' both own '${field}'.`);
      intentFields.set(field, id);
    }
  }
  const shortcuts = new Map<string, string>();
  for (const { id, declaration } of planned) {
    if (declaration.kind !== "command" || !declaration.shortcut) continue;
    if (!declaration.shortcut.shift && !declaration.shortcut.alt)
      throw new Error("A UI command shortcut must include Shift or Alt with the primary modifier.");
    const shortcut = uiCommandShortcutKey(declaration.shortcut);
    const owner = shortcuts.get(shortcut);
    if (owner) throw new Error(`UI commands '${owner}' and '${id}' declare the same shortcut.`);
    shortcuts.set(shortcut, id);
  }
  const originPolicy = compileBrowserOriginPolicy(selection.plugins);
  const selected = new Map(
    selection.plugins
      .filter((entry) => entry.enabled)
      .map(({ release }) => [release.pluginId, release]),
  );
  const registrations = new Map<string, Registration>();
  const diagnostics = new Map<string, UiDiagnostic>();
  const failedRenders = new Set<string>();
  const listeners = new Set<() => void>();
  let disposed = false;
  const contextCodec = (entry: PluginContextRecord) => {
    const registered = registrations.get(entry.pluginId);
    const contribution = registered?.contributions.get(entry.codecId);
    return contribution?.kind === "composer.context.codec" &&
      contribution.codec.schemaVersion === entry.schemaVersion
      ? { registered, codec: contribution.codec }
      : undefined;
  };
  const inspectContext = (
    records: ReadonlyArray<ExtensionContextRecord>,
    scope: PluginContextScope,
  ): ComposerContextFailure | null => {
    for (const entry of records) {
      if (entry.kind !== "plugin") continue;
      if (!isPluginContextRecord(entry))
        return { ok: false, contextId: entry.contextId, reason: "invalid" };
      if (!pluginContextScopeMatches(entry, scope))
        return { ok: false, contextId: entry.contextId, reason: "scope" };
      const binding = disposed ? undefined : contextCodec(entry);
      if (!binding) {
        if (entry.required) return { ok: false, contextId: entry.contextId, reason: "unavailable" };
        continue;
      }
      try {
        const decoded = binding.codec.decode(freezeContextData(structuredClone(entry.payload)));
        if (decoded instanceof Promise) {
          void decoded.catch(() => {});
          return { ok: false, contextId: entry.contextId, reason: "invalid" };
        }
      } catch {
        return { ok: false, contextId: entry.contextId, reason: "invalid" };
      }
    }
    return null;
  };

  const record = (diagnostic: UiDiagnostic) => {
    const key = `${diagnostic.stage}:${diagnostic.contributionId ?? diagnostic.pluginId}`;
    diagnostics.set(key, Object.freeze(diagnostic));
  };
  const implementation = (entry: PlannedContribution) =>
    registrations.get(entry.release.pluginId)?.contributions.get(entry.declaration.localId);
  const missingValidators = () =>
    planned
      .filter(
        (entry) =>
          entry.declaration.kind === "composer.intent.validate" &&
          entry.declaration.required === true &&
          !implementation(entry),
      )
      .map((entry) => entry.id);
  const buildSnapshot = (): ComposerUiRegistrySnapshot => {
    const sidebarCollections: SidebarCollectionPolicy[] = [];
    const views: RegisteredUiView[] = [];
    const commands: RegisteredUiCommand[] = [];
    const searchSources: RegisteredPluginSearch[] = [];
    const pages: RegisteredPluginPage[] = [];
    const toolbar: RegisteredUiComponent[] = [];
    const workspacePanels: RegisteredWorkspacePanel[] = [];
    const pullRequestCodeViews: RegisteredPullRequestCodeView[] = [];
    const browserMenu: RegisteredBrowserComponent[] = [];
    const browserPanels: RegisteredBrowserComponent[] = [];
    const browserToolbar: RegisteredBrowserComponent[] = [];
    const decorators: RegisteredUiComponent[] = [];
    let replacement: RegisteredUiComponent | null = null;
    let editor: RegisteredUiComponent | null = null;
    let layout: RegisteredUiComponent | null = null;
    for (const entry of planned) {
      const registration = registrations.get(entry.release.pluginId);
      const contribution = registration?.contributions.get(entry.declaration.localId);
      if (
        !registration ||
        !contribution ||
        contribution.kind === "browser.navigation.deny" ||
        contribution.kind === "composer.context.codec" ||
        contribution.kind === "composer.intent.validate" ||
        contribution.kind === "composer.intent.prepare" ||
        failedRenders.has(entry.id)
      )
        continue;
      if (contribution.kind === "sidebar.collection") {
        if (entry.declaration.kind === "sidebar.collection") {
          sidebarCollections.push(
            Object.freeze({
              id: entry.id,
              fields: entry.declaration.fields,
              select: contribution.select,
            }),
          );
        }
        continue;
      }
      if (contribution.kind === "command") {
        const declaration = entry.declaration;
        if (declaration.kind !== "command") continue;
        commands.push(
          Object.freeze({
            id: entry.id,
            instanceId: registration.instanceId,
            title: declaration.title,
            scope: declaration.scope,
            searchTerms: Object.freeze([...(declaration.searchTerms ?? [])]),
            ...(declaration.shortcut && { shortcut: Object.freeze({ ...declaration.shortcut }) }),
            ...(contribution.available && { available: contribution.available }),
            execute: contribution.execute,
          }),
        );
        continue;
      }
      if (contribution.kind === "pull-request.code-view") {
        if (entry.declaration.kind === contribution.kind) {
          pullRequestCodeViews.push(
            Object.freeze({
              id: entry.id,
              label: entry.declaration.label,
              instanceId: registration.instanceId,
              Component: contribution.Component,
            }),
          );
        }
        continue;
      }
      if (
        contribution.kind === "view.contribution" ||
        contribution.kind === "view.decorator" ||
        contribution.kind === "view.replacement"
      ) {
        views.push(
          Object.freeze({
            ...contribution,
            id: entry.id,
            instanceId: registration.instanceId,
            selected: selection.selectedViews?.[contribution.surface] === entry.id,
          }),
        );
        continue;
      }
      if (contribution.kind === "search.source") {
        searchSources.push(
          Object.freeze({
            id: entry.id,
            instanceId: registration.instanceId,
            identity: {
              pluginId: entry.release.pluginId,
              releaseId: entry.release.releaseId,
              hostApiVersion: entry.release.hostApiVersion,
            },
            search: contribution.search,
          }),
        );
        continue;
      }
      if (contribution.kind === "navigation.page" || contribution.kind === "settings.page") {
        const declaration = entry.declaration;
        if (declaration.kind !== contribution.kind) continue;
        pages.push(
          Object.freeze({
            id: entry.id,
            instanceId: registration.instanceId,
            kind: contribution.kind,
            pluginId: entry.release.pluginId,
            releaseId: entry.release.releaseId,
            title: declaration.title,
            fields: freezeContextData(
              structuredClone(
                declaration.kind === "settings.page" ? (declaration.fields ?? []) : [],
              ),
            ),
            searchTerms: Object.freeze([
              ...(declaration.searchTerms ?? []),
              ...(declaration.kind === "settings.page"
                ? (declaration.fields ?? []).flatMap((field) => [
                    field.label,
                    ...(field.searchTerms ?? []),
                  ])
                : []),
            ]),
            Component: contribution.Component,
          }),
        );
        continue;
      }
      if (
        contribution.kind === "browser.toolbar" ||
        contribution.kind === "browser.menu" ||
        contribution.kind === "browser.panel"
      ) {
        const surface = {
          "browser.toolbar": browserToolbar,
          "browser.menu": browserMenu,
          "browser.panel": browserPanels,
        }[contribution.kind];
        surface.push(
          Object.freeze({
            id: entry.id,
            pluginId: entry.release.pluginId,
            releaseId: entry.release.releaseId,
            instanceId: registration.instanceId,
            Component: contribution.Component,
          }),
        );
        continue;
      }
      if (contribution.kind === "workspace.panel") {
        if (entry.declaration.kind !== "workspace.panel") continue;
        workspacePanels.push(
          Object.freeze({
            ...(contribution.followActiveThread === true && { followActiveThread: true as const }),
            id: entry.id,
            pluginId: entry.release.pluginId,
            releaseId: entry.release.releaseId,
            instanceId: registrations.get(entry.release.pluginId)!.instanceId,
            title: entry.declaration.title,
            Component: contribution.Component,
          }),
        );
        continue;
      }
      const component = Object.freeze({
        id: entry.id,
        pluginId: entry.release.pluginId,
        releaseId: entry.release.releaseId,
        instanceId: registration.instanceId,
        Component: contribution.Component,
      });
      switch (contribution.kind) {
        case "toolbar":
          toolbar.push(component);
          break;
        case "decorator":
          decorators.push(component);
          break;
        case "composer.layout":
          if (selection.selectedLayout === entry.id) layout = component;
          break;
        case "composer.editor":
          if (selection.selectedEditor === entry.id) editor = component;
          break;
        case "replacement":
          if (selection.selectedReplacement === entry.id) replacement = component;
          break;
      }
    }
    return Object.freeze({
      sidebarCollections: Object.freeze(sidebarCollections),
      views: Object.freeze(views),
      commands: Object.freeze(commands),
      pages: Object.freeze(pages),
      searchSources: Object.freeze(searchSources),
      workspacePanels: Object.freeze(workspacePanels),
      toolbar: Object.freeze(toolbar),
      browserToolbar: Object.freeze(browserToolbar),
      pullRequestCodeViews: Object.freeze(pullRequestCodeViews),
      browserMenu: Object.freeze(browserMenu),
      browserPanels: Object.freeze(browserPanels),
      decorators: Object.freeze(decorators),
      replacement,
      editor,
      layout,
      missingRequiredValidators: Object.freeze(missingValidators()),
      diagnostics: Object.freeze([...diagnostics.values()]),
      disposed,
    });
  };
  let snapshot = buildSnapshot();
  const publish = () => {
    snapshot = buildSnapshot();
    for (const listener of listeners) listener();
  };
  const runCleanups = (pluginId: string, cleanups: ReadonlyArray<() => void>) => {
    let failed = false;
    for (let index = cleanups.length - 1; index >= 0; index--) {
      try {
        cleanups[index]!();
      } catch (error) {
        failed = true;
        record({ pluginId, stage: "cleanup", message: errorMessage(error) });
      }
    }
    return failed;
  };

  return Object.freeze({
    deniesPreviewNavigation: (url: string) => disposed || originPolicy.denies(url),
    inspectContext,
    prepareContext: async (
      records: ReadonlyArray<ExtensionContextRecord>,
      scope: PluginContextScope,
      signal: AbortSignal,
      isCurrent: () => boolean,
    ): Promise<ComposerContextPreparation> => {
      const failure = inspectContext(records, scope);
      if (failure) return failure;
      const captured = freezeContextData(structuredClone(records));
      const bindings = new Map(
        captured
          .filter(isPluginContextRecord)
          .map((entry) => [entry, contextCodec(entry)] as const),
      );
      const result: ExtensionContextRecord[] = [];
      for (const entry of captured) {
        if (!isPluginContextRecord(entry)) {
          result.push(entry);
          continue;
        }
        const binding = bindings.get(entry);
        if (!binding) {
          if (entry.required)
            return { ok: false, contextId: entry.contextId, reason: "unavailable" };
          const { prepared: _previous, ...unavailable } = entry;
          result.push(unavailable);
          continue;
        }
        if (signal.aborted || !isCurrent())
          return { ok: false, contextId: entry.contextId, reason: "changed" };
        try {
          const value = await binding.codec.prepare(entry.payload, {
            scope: freezeContextData(structuredClone(scope)),
            signal,
          });
          if (
            signal.aborted ||
            !isCurrent() ||
            disposed ||
            registrations.get(entry.pluginId) !== binding.registered
          )
            return { ok: false, contextId: entry.contextId, reason: "changed" };
          const prepared = decodePreparedPluginContext({
            ...value,
            releaseId: selected.get(entry.pluginId)!.releaseId,
          });
          result.push(freezeContextData(structuredClone({ ...entry, prepared })));
        } catch {
          return {
            ok: false,
            contextId: entry.contextId,
            reason: signal.aborted || !isCurrent() ? "changed" : "invalid",
          };
        }
      }
      return signal.aborted ||
        !isCurrent() ||
        disposed ||
        [...bindings].some(
          ([entry, binding]) => binding && registrations.get(entry.pluginId) !== binding.registered,
        )
        ? { ok: false, contextId: "", reason: "changed" }
        : { ok: true, records: Object.freeze(result) };
    },
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    register: (release: UiPluginRelease, module: unknown) => {
      if (disposed) throw new Error("The composer UI registry is disposed.");
      const expected = selected.get(release.pluginId);
      if (
        !expected ||
        expected.releaseId !== release.releaseId ||
        expected.hostApiVersion !== release.hostApiVersion
      )
        throw new Error("The UI release is not selected.");
      if (registrations.has(release.pluginId))
        throw new Error(`UI plugin '${release.pluginId}' is already active.`);
      const cleanups: Array<() => void> = [];
      let acceptingCleanups = true;
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return false;
        cleaned = true;
        acceptingCleanups = false;
        return runCleanups(release.pluginId, cleanups);
      };
      try {
        const plugin = validateUiPluginIdentity(module, expected);
        const activated: unknown = plugin.activate?.((finalizer) => {
          if (typeof finalizer !== "function")
            throw new Error("A UI activation cleanup must be a function.");
          if (acceptingCleanups) cleanups.push(finalizer);
          else runCleanups(release.pluginId, [finalizer]);
        });
        acceptingCleanups = false;
        if (activated !== undefined) {
          if (activated instanceof Promise) void activated.catch(() => {});
          throw new Error("UI activation must complete synchronously and register owned cleanup.");
        }
        const registration: Registration = {
          instanceId: ++nextUiInstanceId,
          contributions: new Map(
            plugin.contributions.map((entry) => [entry.localId, Object.freeze({ ...entry })]),
          ),
          cleanup,
        };
        registrations.set(release.pluginId, registration);
        for (const [key, diagnostic] of diagnostics)
          if (diagnostic.pluginId === release.pluginId) diagnostics.delete(key);
        for (const entry of expected.contributions)
          failedRenders.delete(uiContributionId(release.pluginId, entry.localId));
        publish();
        return () => {
          if (registrations.get(release.pluginId) !== registration) return;
          registrations.delete(release.pluginId);
          // Revoke retained controllers before any plugin-owned cleanup can use them.
          publish();
          if (cleanup()) publish();
        };
      } catch (error) {
        cleanup();
        record({ pluginId: release.pluginId, stage: "activation", message: errorMessage(error) });
        publish();
        throw error;
      }
    },
    markUnavailable: (pluginId: string, error: unknown, reason?: UiUnavailableReason) => {
      if (!selected.has(pluginId)) throw new Error(`UI plugin '${pluginId}' is not selected.`);
      const registration = registrations.get(pluginId);
      registrations.delete(pluginId);
      record({
        pluginId,
        stage: "load",
        message: errorMessage(error),
        ...(reason === undefined ? {} : { unavailable: reason }),
      });
      publish();
      if (registration?.cleanup()) publish();
    },
    reportRenderFailure: (contributionId: string, error: unknown) => {
      const entry = planned.find((candidate) => candidate.id === contributionId);
      if (
        !entry ||
        entry.declaration.kind === "command" ||
        entry.declaration.kind === "browser.navigation.deny" ||
        entry.declaration.kind === "sidebar.collection" ||
        entry.declaration.kind === "composer.context.codec" ||
        entry.declaration.kind === "composer.intent.prepare" ||
        entry.declaration.kind === "composer.intent.validate" ||
        failedRenders.has(contributionId)
      )
        return;
      failedRenders.add(contributionId);
      record({
        pluginId: entry.release.pluginId,
        contributionId,
        stage: "render",
        message: errorMessage(error),
      });
      publish();
    },
    selectSidebarCollection: (input: SidebarCollectionInput) =>
      selectSidebarCollection(input, disposed ? [] : snapshot.sidebarCollections),
    prepare: (intent: ComposerIntent) => {
      const captured = snapshot;
      return prepareComposerIntent(
        intent,
        planned.flatMap((entry) => {
          if (entry.declaration.kind !== "composer.intent.prepare") return [];
          const contribution = implementation(entry);
          return [
            {
              id: entry.id,
              fields: entry.declaration.fields,
              required: entry.declaration.required === true,
              ...(contribution?.kind === "composer.intent.prepare" && {
                prepare: contribution.prepare,
              }),
            },
          ];
        }),
        () => !disposed && snapshot === captured,
      );
    },
    validate: (intent: ComposerIntent): ComposerValidationResult => {
      if (intent.submissionTarget === "pending-user-input") return allow;
      if (disposed)
        return Object.freeze({
          decision: "reject",
          message: "Composer validation is unavailable because its registry is disposed.",
        });
      const missing = snapshot.missingRequiredValidators[0];
      if (missing !== undefined)
        return Object.freeze({
          decision: "reject",
          contributionId: missing,
          message: `Required composer validation '${missing}' is unavailable.`,
        });
      const captured: ComposerIntent = Object.freeze({
        ...intent,
        snapshot: Object.freeze({ ...intent.snapshot }),
      });
      for (const entry of planned) {
        const contribution = implementation(entry);
        if (contribution?.kind !== "composer.intent.validate") continue;
        try {
          const result: unknown = contribution.validate(captured);
          if (typeof result === "object" && result !== null && "decision" in result) {
            if (result.decision === "allow") continue;
            if (
              result.decision === "reject" &&
              "message" in result &&
              typeof result.message === "string" &&
              result.message.trim().length > 0
            ) {
              return Object.freeze({
                decision: "reject",
                contributionId: entry.id,
                message: result.message,
              });
            }
          }
          if (result instanceof Promise) void result.catch(() => {});
          throw new Error("Composer validation must return a synchronous allow or reject result.");
        } catch (error) {
          record({
            pluginId: entry.release.pluginId,
            contributionId: entry.id,
            stage: "validation",
            message: errorMessage(error),
          });
          publish();
          return Object.freeze({
            decision: "reject",
            contributionId: entry.id,
            message: `Composer validation '${entry.id}' failed.`,
          });
        }
      }
      return allow;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      const active = [...registrations.values()];
      registrations.clear();
      publish();
      let cleanupDiagnostics = false;
      for (let index = active.length - 1; index >= 0; index--) {
        cleanupDiagnostics = active[index]!.cleanup() || cleanupDiagnostics;
      }
      if (cleanupDiagnostics) publish();
      listeners.clear();
    },
  });
}
import type { FeaturePluginIdentity } from "./feature.ts";
