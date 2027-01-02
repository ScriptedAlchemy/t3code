import { prepareComposerIntent, type ComposerPreparationResult } from "./uiIntent.ts";
import type { ComponentType } from "react";

import type { FeatureDependencyUnavailableKind } from "./featureDependencyPlan.ts";
import type { BrowserSurfaceProps } from "./browser.ts";

import type {
  ComposerDraftHistory,
  ComposerIntent,
  PullRequestCodeViewProps,
  ComposerSurfaceProps,
  ComposerValidationResult,
  PluginPageProps,
  PluginSearch,
  UiContribution,
} from "./ui.ts";
import type { SidebarCollectionPolicy } from "./uiCollections.ts";
import type { UiCommandContribution, UiCommandDeclaration } from "./uiCommands.ts";
import type { ComposerContextCodec } from "./uiComposerContext.ts";
import {
  compileBrowserOriginPolicy,
  decodeBrowserUiPluginSelection,
  uiContributionId,
  validateUiPluginIdentity,
  type BrowserUiContributionDeclaration,
  type BrowserUiPluginRelease,
  type BrowserUiPluginSelection,
  type PluginSettingField,
} from "./uiRelease.ts";
import type { ScreenViewProps } from "./screenView.ts";
import type { UiViewContribution } from "./uiViews.ts";
import type { WorkspacePanelProps } from "./workspace.ts";

/** Why a plugin was withheld, in terms a host can translate without parsing messages. */
export type UiUnavailableReason = FeatureDependencyUnavailableKind;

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
  /** Changes on every registration, so controllers retained by an earlier load stay fenced. */
  readonly instanceId: number;
  readonly Component: ComponentType<BrowserSurfaceProps>;
}

export interface RegisteredPullRequestCodeView {
  readonly pluginId: string;
  readonly id: string;
  readonly label: string;
  readonly Component: ComponentType<PullRequestCodeViewProps>;
}

export interface RegisteredPluginPage {
  readonly retainAcrossProjects?: true;
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly instanceId: number;
  readonly kind: "navigation.page";
  readonly title: string;
  readonly Component: ComponentType<PluginPageProps>;
}

export interface RegisteredWorkspacePanel {
  readonly followActiveThread?: true;
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  /** Changes on every registration, so retained capabilities from an earlier load stay fenced. */
  readonly instanceId: number;
  readonly title: string;
  readonly Component: ComponentType<WorkspacePanelProps>;
}

/** Every entry changes `instanceId` on registration, so capabilities from an earlier load stay fenced. */
interface RegisteredFeatureContribution {
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly instanceId: number;
}

export type RegisteredUiView = RegisteredFeatureContribution & {
  readonly selected: boolean;
} & Pick<UiViewContribution, "kind" | "surface" | "Component">;

/** The live view of the screen with the same qualified ID, which also gives it its title. */
export interface RegisteredScreenView extends RegisteredFeatureContribution {
  readonly Component: ComponentType<ScreenViewProps>;
}

export interface RegisteredSearchSource extends RegisteredFeatureContribution {
  readonly search: PluginSearch;
}

export interface RegisteredContextCodec extends RegisteredFeatureContribution {
  readonly schemaVersion: number;
  readonly codec: ComposerContextCodec;
}

export interface RegisteredSettingsPage extends RegisteredFeatureContribution {
  readonly title: string;
  /** The page's own terms followed by its field labels and field terms. */
  readonly searchTerms: ReadonlyArray<string>;
  readonly fields: ReadonlyArray<PluginSettingField>;
  readonly Component: ComponentType<PluginPageProps>;
}

export interface RegisteredUiCommand extends RegisteredFeatureContribution, UiCommandDeclaration {
  readonly available?: NonNullable<UiCommandContribution["available"]>;
  readonly execute: UiCommandContribution["execute"];
}

export type ComposerReleaseOwner = Pick<RegisteredUiComponent, "pluginId" | "releaseId">;

interface RegisteredComposerLayout extends RegisteredUiComponent {
  readonly instanceId: number;
}

export interface ComposerUiRegistrySnapshot {
  readonly pages: ReadonlyArray<RegisteredPluginPage>;
  readonly settingsPages: ReadonlyArray<RegisteredSettingsPage>;
  readonly commands: ReadonlyArray<RegisteredUiCommand>;
  readonly hasCommandShortcuts: boolean;
  readonly hasComposerValidators: boolean;
  readonly composerPreparers: ReadonlyArray<ComposerReleaseOwner>;
  readonly layout: RegisteredComposerLayout | null;
  readonly sidebarCollections: ReadonlyArray<SidebarCollectionPolicy>;
  readonly workspacePanels: ReadonlyArray<RegisteredWorkspacePanel>;
  readonly pullRequestCodeViews: ReadonlyArray<RegisteredPullRequestCodeView>;
  readonly views: ReadonlyArray<RegisteredUiView>;
  readonly screenViews: ReadonlyArray<RegisteredScreenView>;
  readonly searchSources: ReadonlyArray<RegisteredSearchSource>;
  readonly draftHistory: ComposerDraftHistory | null;
  /** The release whose history `draftHistory` is, so a host can check it still runs that one. */
  readonly draftHistoryOwner: { readonly pluginId: string; readonly releaseId: string } | null;
  readonly contextCodecs: ReadonlyArray<RegisteredContextCodec>;
  readonly toolbar: ReadonlyArray<RegisteredUiComponent>;
  readonly browserToolbar: ReadonlyArray<RegisteredBrowserComponent>;
  readonly browserMenu: ReadonlyArray<RegisteredBrowserComponent>;
  readonly browserPanels: ReadonlyArray<RegisteredBrowserComponent>;
  readonly decorators: ReadonlyArray<RegisteredUiComponent>;
  readonly replacement: RegisteredUiComponent | null;
  readonly editor: RegisteredUiComponent | null;
  readonly missingRequiredValidators: ReadonlyArray<string>;
  readonly diagnostics: ReadonlyArray<UiDiagnostic>;
  readonly disposed: boolean;
}

export interface ComposerUiRegistry {
  readonly register: (release: BrowserUiPluginRelease, module: unknown) => () => void;
  readonly markUnavailable: (
    pluginId: string,
    error: unknown,
    reason?: UiUnavailableReason,
  ) => void;
  readonly reportRenderFailure: (contributionId: string, error: unknown) => void;
  /** The user asked for a contribution again after its render failed. */
  readonly retryRender: (contributionId: string) => void;
  readonly getSnapshot: () => ComposerUiRegistrySnapshot;
  readonly deniesPreviewNavigation: (url: string) => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly prepare: (
    intent: ComposerIntent,
    admit?: (owner: ComposerReleaseOwner) => boolean,
  ) => ComposerPreparationResult;
  readonly validate: (
    intent: ComposerIntent,
    admit?: (owner: ComposerReleaseOwner) => boolean,
  ) => ComposerValidationResult;
  readonly dispose: () => void;
}

interface PlannedContribution {
  readonly id: string;
  readonly release: BrowserUiPluginRelease;
  readonly declaration: BrowserUiContributionDeclaration;
}

interface Registration {
  readonly instanceId: number;
  readonly contributions: ReadonlyMap<string, UiContribution>;
  readonly screenViews: ReadonlyArray<RegisteredScreenView>;
  readonly cleanup: () => void;
}

function orderContributions(
  selection: BrowserUiPluginSelection,
): ReadonlyArray<PlannedContribution> {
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

const renderedKind = (kind: BrowserUiContributionDeclaration["kind"]) =>
  kind !== "composer.intent.prepare" &&
  kind !== "composer.intent.validate" &&
  kind !== "search.source" &&
  kind !== "composer.drafts" &&
  kind !== "composer.context.codec" &&
  kind !== "browser.navigation.deny" &&
  kind !== "command" &&
  kind !== "sidebar.collection";

/** Whether a contribution's render failed, and nobody asked for it again. It may do nothing then. */
export const hasStopped = (
  { diagnostics }: Pick<ComposerUiRegistrySnapshot, "diagnostics">,
  contributionId: string,
): boolean =>
  diagnostics.some(
    (diagnostic) => diagnostic.stage === "render" && diagnostic.contributionId === contributionId,
  );

/**
 * These fill a place of their own, where the host shows that they stopped and offers them again.
 * For every other kind the host draws its own view instead, so a failed one is no longer listed.
 */
const ownsItsPlace = (kind: BrowserUiContributionDeclaration["kind"]) =>
  kind === "navigation.page" || kind === "settings.page" || kind === "workspace.panel";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const allow = Object.freeze({ decision: "allow" } as const);
const emptyContributions = Object.freeze([]);

const unavailableValidator = (id: string) =>
  Object.freeze({
    decision: "reject" as const,
    contributionId: id,
    message: `Required composer validation '${id}' is unavailable.`,
  });

const disposedValidation = Object.freeze({
  decision: "reject" as const,
  message: "Composer validation is unavailable because its registry is disposed.",
});

export function createComposerUiRegistry(
  input: BrowserUiPluginSelection,
  hasRequiredServices?: (snapshot: ComposerIntent["snapshot"], pluginId: string) => boolean,
): ComposerUiRegistry {
  const selection = decodeBrowserUiPluginSelection(input);
  const browserOriginPolicy = compileBrowserOriginPolicy(selection.plugins);
  const planned = orderContributions(selection);
  const preparers = planned.filter(
    ({ declaration }) => declaration.kind === "composer.intent.prepare",
  );
  const composerPreparers = Object.freeze(
    [...new Set(preparers.map(({ release }) => release))].map(({ pluginId, releaseId }) =>
      Object.freeze({ pluginId, releaseId }),
    ),
  );
  const hasComposerValidators = planned.some(
    ({ declaration }) => declaration.kind === "composer.intent.validate",
  );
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
  let nextInstanceId = 0;
  let revision = 0;

  const record = (diagnostic: UiDiagnostic) => {
    const key = `${diagnostic.stage}:${diagnostic.contributionId ?? diagnostic.pluginId}`;
    diagnostics.set(key, Object.freeze(diagnostic));
    revision++;
  };
  const implementation = (entry: PlannedContribution) =>
    registrations.get(entry.release.pluginId)?.contributions.get(entry.declaration.localId);
  const validators = planned.filter(
    ({ declaration }) => declaration.kind === "composer.intent.validate",
  );
  const isRequiredValidator = ({ declaration }: PlannedContribution) =>
    declaration.kind === "composer.intent.validate" && declaration.required === true;
  const requiredValidators = validators.filter(isRequiredValidator);
  const buildSnapshot = (): ComposerUiRegistrySnapshot => {
    const toolbar: RegisteredUiComponent[] = [];
    const pullRequestCodeViews: RegisteredPullRequestCodeView[] = [];
    const decorators: RegisteredUiComponent[] = [];
    const workspacePanels: RegisteredWorkspacePanel[] = [];
    const pages: RegisteredPluginPage[] = [];
    const views: RegisteredUiView[] = [];
    const searchSources: RegisteredSearchSource[] = [];
    let draftHistory: ComposerDraftHistory | null = null;
    let draftHistoryOwner: { readonly pluginId: string; readonly releaseId: string } | null = null;
    const contextCodecs: RegisteredContextCodec[] = [];
    const browserToolbar: RegisteredBrowserComponent[] = [];
    const browserMenu: RegisteredBrowserComponent[] = [];
    const browserPanels: RegisteredBrowserComponent[] = [];
    const settingsPages: RegisteredSettingsPage[] = [];
    const commands: RegisteredUiCommand[] = [];
    const sidebarCollections: SidebarCollectionPolicy[] = [];
    let layout: RegisteredComposerLayout | null = null;
    let replacement: RegisteredUiComponent | null = null;
    let editor: RegisteredUiComponent | null = null;
    for (const entry of planned) {
      const contribution = implementation(entry);
      if (
        !contribution ||
        contribution.kind === "composer.intent.prepare" ||
        contribution.kind === "composer.intent.validate" ||
        contribution.kind === "browser.navigation.deny" ||
        (failedRenders.has(entry.id) && !ownsItsPlace(contribution.kind))
      )
        continue;
      const owner = {
        id: entry.id,
        pluginId: entry.release.pluginId,
        releaseId: entry.release.releaseId,
        instanceId: registrations.get(entry.release.pluginId)!.instanceId,
      };
      if (
        contribution.kind === "view.contribution" ||
        contribution.kind === "view.decorator" ||
        contribution.kind === "view.replacement"
      ) {
        if (
          entry.declaration.kind === contribution.kind &&
          "surface" in entry.declaration &&
          entry.declaration.surface === contribution.surface
        )
          views.push(
            Object.freeze({
              ...owner,
              kind: contribution.kind,
              selected:
                contribution.kind === "view.replacement" &&
                selection.selectedViews?.[contribution.surface] === entry.id,
              surface: contribution.surface,
              Component: contribution.Component,
            }) as RegisteredUiView,
          );
        continue;
      }
      if (
        contribution.kind === "browser.toolbar" ||
        contribution.kind === "browser.menu" ||
        contribution.kind === "browser.panel"
      ) {
        if (entry.declaration.kind === contribution.kind)
          ({
            "browser.toolbar": browserToolbar,
            "browser.menu": browserMenu,
            "browser.panel": browserPanels,
          })[contribution.kind].push(
            Object.freeze({ ...owner, Component: contribution.Component }),
          );
        continue;
      }
      if (contribution.kind === "settings.page") {
        const declaration = entry.declaration;
        if (declaration.kind === contribution.kind) {
          const fields = declaration.fields ?? [];
          settingsPages.push(
            Object.freeze({
              ...owner,
              title: declaration.title,
              searchTerms: Object.freeze([
                ...(declaration.searchTerms ?? []),
                ...fields.flatMap((field) => [field.label, ...(field.searchTerms ?? [])]),
              ]),
              fields: Object.freeze(fields.map((field) => Object.freeze({ ...field }))),
              Component: contribution.Component,
            }),
          );
        }
        continue;
      }
      if (contribution.kind === "command") {
        const declaration = entry.declaration;
        if (declaration.kind === contribution.kind)
          commands.push(
            Object.freeze({
              ...owner,
              title: declaration.title,
              scope: declaration.scope,
              searchTerms: Object.freeze([...(declaration.searchTerms ?? [])]),
              ...(declaration.shortcut && { shortcut: declaration.shortcut }),
              ...(contribution.available && { available: contribution.available }),
              execute: contribution.execute,
            }),
          );
        continue;
      }
      if (contribution.kind === "sidebar.collection") {
        if (entry.declaration.kind === contribution.kind)
          sidebarCollections.push(
            Object.freeze({
              id: entry.id,
              pluginId: owner.pluginId,
              releaseId: owner.releaseId,
              fields: entry.declaration.fields,
              select: contribution.select,
            }),
          );
        continue;
      }
      if (contribution.kind === "search.source") {
        if (entry.declaration.kind === contribution.kind)
          searchSources.push(Object.freeze({ ...owner, search: contribution.search }));
        continue;
      }
      if (contribution.kind === "composer.drafts") {
        if (draftHistory === null) {
          draftHistory = contribution.history;
          draftHistoryOwner = { pluginId: owner.pluginId, releaseId: owner.releaseId };
        }
        continue;
      }
      if (contribution.kind === "composer.context.codec") {
        if (entry.declaration.kind === contribution.kind)
          contextCodecs.push(
            Object.freeze({
              ...owner,
              schemaVersion: entry.declaration.schemaVersion,
              codec: contribution.codec,
            }),
          );
        continue;
      }
      if (contribution.kind === "pull-request.code-view") {
        if (entry.declaration.kind === contribution.kind) {
          pullRequestCodeViews.push(
            Object.freeze({
              id: entry.id,
              pluginId: entry.release.pluginId,
              label: entry.declaration.label,
              Component: contribution.Component,
            }),
          );
        }
        continue;
      }
      if (contribution.kind === "navigation.page") {
        if (entry.declaration.kind === contribution.kind) {
          pages.push(
            Object.freeze({
              ...(contribution.retainAcrossProjects === true && {
                retainAcrossProjects: true as const,
              }),
              id: entry.id,
              pluginId: entry.release.pluginId,
              releaseId: entry.release.releaseId,
              instanceId: registrations.get(entry.release.pluginId)!.instanceId,
              kind: contribution.kind,
              title: entry.declaration.title,
              Component: contribution.Component,
            }),
          );
        }
        continue;
      }
      if (contribution.kind === "workspace.panel") {
        if (entry.declaration.kind === contribution.kind) {
          workspacePanels.push(
            Object.freeze({
              ...(contribution.followActiveThread === true && {
                followActiveThread: true as const,
              }),
              id: entry.id,
              pluginId: entry.release.pluginId,
              releaseId: entry.release.releaseId,
              instanceId: registrations.get(entry.release.pluginId)!.instanceId,
              title: entry.declaration.title,
              Component: contribution.Component,
            }),
          );
        }
        continue;
      }
      const component = Object.freeze({
        id: entry.id,
        pluginId: entry.release.pluginId,
        releaseId: entry.release.releaseId,
        instanceId: registrations.get(entry.release.pluginId)!.instanceId,
        Component: contribution.Component,
      });
      switch (contribution.kind) {
        case "toolbar":
          toolbar.push(component);
          break;
        case "decorator":
          decorators.push(component);
          break;
        case "replacement":
          if (selection.selectedReplacement === entry.id) replacement = component;
          break;
        case "composer.layout":
          if (selection.selectedLayout === entry.id)
            layout = Object.freeze({ ...component, instanceId: owner.instanceId });
          break;
        case "composer.editor":
          if (selection.selectedEditor === entry.id) editor = component;
          break;
      }
    }
    // In the selection's order, whichever remote loaded first.
    const screenViews = [...selected.keys()].flatMap(
      (pluginId) => registrations.get(pluginId)?.screenViews ?? [],
    );
    return Object.freeze({
      pages: Object.freeze(pages),
      settingsPages: settingsPages.length === 0 ? emptyContributions : Object.freeze(settingsPages),
      commands: commands.length === 0 ? emptyContributions : Object.freeze(commands),
      hasCommandShortcuts: commands.some((command) => command.shortcut !== undefined),
      hasComposerValidators: !disposed && hasComposerValidators,
      composerPreparers: disposed ? emptyContributions : composerPreparers,
      layout,
      sidebarCollections:
        sidebarCollections.length === 0 ? emptyContributions : Object.freeze(sidebarCollections),
      workspacePanels: Object.freeze(workspacePanels),
      toolbar: Object.freeze(toolbar),
      browserToolbar: Object.freeze(browserToolbar),
      browserMenu: Object.freeze(browserMenu),
      browserPanels: Object.freeze(browserPanels),
      pullRequestCodeViews: Object.freeze(pullRequestCodeViews),
      views: Object.freeze(views),
      screenViews: screenViews.length === 0 ? emptyContributions : Object.freeze(screenViews),
      searchSources: Object.freeze(searchSources),
      draftHistory,
      draftHistoryOwner,
      contextCodecs: Object.freeze(contextCodecs),
      decorators: Object.freeze(decorators),
      replacement,
      editor,
      missingRequiredValidators: Object.freeze(
        requiredValidators.filter((entry) => !implementation(entry)).map((entry) => entry.id),
      ),
      diagnostics: Object.freeze([...diagnostics.values()]),
      disposed,
    });
  };
  let snapshot = buildSnapshot();
  const publish = () => {
    snapshot = buildSnapshot();
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        // Observers cannot undo a published registration or interrupt its cleanup.
        globalThis.reportError?.(error);
      }
    }
  };
  // A cleanup failure belongs to the registration being cleaned up. Once a newer
  // registration of the same plugin exists, the failure must not mark it unhealthy.
  const runCleanups = (
    pluginId: string,
    owner: () => Registration | undefined,
    cleanups: ReadonlyArray<() => void>,
  ) => {
    for (let index = cleanups.length - 1; index >= 0; index--) {
      try {
        cleanups[index]!();
      } catch (error) {
        const current = registrations.get(pluginId);
        if (current === undefined || current === owner())
          record({ pluginId, stage: "cleanup", message: errorMessage(error) });
      }
    }
  };
  // Publish the removal before plugin cleanup runs, so capabilities retained by the
  // removed registration already observe it as gone if cleanup calls back into them.
  // Cleanup can then record diagnostics; publish once more only when it did.
  const publishAround = (cleanup: () => void) => {
    publish();
    const before = revision;
    cleanup();
    if (revision !== before) publish();
  };

  return Object.freeze({
    getSnapshot: () => snapshot,
    deniesPreviewNavigation: (url: string) => disposed || browserOriginPolicy.denies(url),
    subscribe: (listener: () => void) => {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    register: (release: BrowserUiPluginRelease, module: unknown) => {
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
      let owned: Registration | undefined;
      const owner = () => owned;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        acceptingCleanups = false;
        runCleanups(release.pluginId, owner, cleanups);
      };
      try {
        const plugin = validateUiPluginIdentity(module, expected);
        const activated: unknown = plugin.activate?.((finalizer) => {
          if (typeof finalizer !== "function")
            throw new Error("A UI activation cleanup must be a function.");
          if (acceptingCleanups) cleanups.push(finalizer);
          else runCleanups(release.pluginId, owner, [finalizer]);
        });
        acceptingCleanups = false;
        if (activated !== undefined) {
          if (activated instanceof Promise) void activated.catch(() => {});
          throw new Error("UI activation must complete synchronously and register owned cleanup.");
        }
        const instanceId = ++nextInstanceId;
        const registration: Registration = {
          instanceId,
          contributions: new Map(
            plugin.contributions.map((entry) => [entry.localId, Object.freeze({ ...entry })]),
          ),
          screenViews: Object.entries(plugin.views ?? {}).map(([localId, { Component }]) =>
            Object.freeze({
              id: uiContributionId(release.pluginId, localId),
              pluginId: release.pluginId,
              releaseId: release.releaseId,
              instanceId,
              Component,
            }),
          ),
          cleanup,
        };
        if (disposed) throw new Error("The composer UI registry is disposed.");
        owned = registration;
        registrations.set(release.pluginId, registration);
        for (const [key, diagnostic] of diagnostics)
          if (diagnostic.pluginId === release.pluginId) diagnostics.delete(key);
        for (const localId of [
          ...expected.contributions.map((entry) => entry.localId),
          ...(expected.views ?? []),
        ])
          failedRenders.delete(uiContributionId(release.pluginId, localId));
        publish();
        return () => {
          if (registrations.get(release.pluginId) !== registration) return;
          registrations.delete(release.pluginId);
          publishAround(cleanup);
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
      // Record the load failure before cleanup: a replacement registered from inside
      // cleanup clears this plugin's diagnostics, so the newer load stays healthy.
      record({
        pluginId,
        stage: "load",
        message: errorMessage(error),
        ...(reason === undefined ? {} : { unavailable: reason }),
      });
      publishAround(() => registration?.cleanup());
    },
    reportRenderFailure: (contributionId: string, error: unknown) => {
      const entry = planned.find(
        ({ id, declaration }) => id === contributionId && renderedKind(declaration.kind),
      );
      const owner =
        entry?.release ?? snapshot.screenViews.find((view) => view.id === contributionId);
      if (!owner || failedRenders.has(contributionId)) return;
      failedRenders.add(contributionId);
      record({
        pluginId: owner.pluginId,
        contributionId,
        stage: "render",
        message: errorMessage(error),
      });
      publish();
    },
    retryRender: (contributionId: string) => {
      if (!failedRenders.delete(contributionId)) return;
      diagnostics.delete(`render:${contributionId}`);
      publish();
    },
    prepare: (intent: ComposerIntent, admit?: (owner: ComposerReleaseOwner) => boolean) => {
      const admitted = preparers.filter(({ release }) => admit?.(release) ?? true);
      const owners = admitted.map((entry) => registrations.get(entry.release.pluginId));
      return prepareComposerIntent(
        intent,
        admitted.flatMap((entry) => {
          const { declaration, id } = entry;
          if (declaration.kind !== "composer.intent.prepare") return [];
          const contribution = implementation(entry);
          return [
            {
              id,
              fields: declaration.fields,
              required: declaration.required === true,
              ...(contribution?.kind === "composer.intent.prepare" && {
                prepare: contribution.prepare,
              }),
            },
          ];
        }),
        () =>
          !disposed &&
          admitted.every(
            (entry, index) => registrations.get(entry.release.pluginId) === owners[index],
          ),
      );
    },
    validate: (
      intent: ComposerIntent,
      admit?: (owner: ComposerReleaseOwner) => boolean,
    ): ComposerValidationResult => {
      if (intent.submissionTarget === "pending-user-input") return allow;
      if (disposed) return disposedValidation;
      const admitted = admit ? validators.filter(({ release }) => admit(release)) : validators;
      const required = admit ? admitted.filter(isRequiredValidator) : requiredValidators;
      const missing = admit
        ? required.find((entry) => !implementation(entry))?.id
        : snapshot.missingRequiredValidators[0];
      if (missing !== undefined) return unavailableValidator(missing);
      const owners = required.map(({ release }) => registrations.get(release.pluginId));
      const captured: ComposerIntent = Object.freeze({
        ...intent,
        snapshot: Object.freeze({ ...intent.snapshot }),
      });
      for (const entry of admitted) {
        const contribution = implementation(entry);
        if (contribution?.kind !== "composer.intent.validate") continue;
        if (
          entry.release.requiredServices?.length &&
          !hasRequiredServices?.(captured.snapshot, entry.release.pluginId)
        ) {
          if (isRequiredValidator(entry)) return unavailableValidator(entry.id);
          continue;
        }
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
      const changed = required.find(
        ({ release }, index) => registrations.get(release.pluginId) !== owners[index],
      );
      if (changed) return unavailableValidator(changed.id);
      return disposed ? disposedValidation : allow;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      const active = [...registrations.values()];
      registrations.clear();
      publishAround(() => {
        for (let index = active.length - 1; index >= 0; index--) active[index]!.cleanup();
      });
      listeners.clear();
    },
  });
}
