import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";

import {
  pluginHostSurface,
  pluginSettingsTarget,
  type PluginScreenTarget,
} from "../pluginCatalog/screens.ts";
import type { EnvironmentProject } from "../state/models.ts";

import { admittedRuntimeReleases } from "./admission.ts";
import type { PluginRuntimeContribution } from "./contributions.ts";
import type { FeatureBridgeContext } from "./featureBridge.ts";

import { navigationPageId, type NavigationPageTarget } from "./navigationPage.ts";
import type { SearchMount, SearchResults } from "./protocol.ts";
import { ownedBy } from "./searchRules.ts";

type Config = Pick<ServerConfig, "environment" | "featurePlugins"> | null | undefined;
type Release = { readonly pluginId: string; readonly releaseId: string };

/** Where a plugin search runs: always a project, and a thread when one is open. */
export type PluginSearchScope = {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId?: string;
};

/** The owner a search's or page's reads are bound to, as the feature bridge names it. */
export function pluginReadOwner(scope: {
  readonly environmentId: string;
  readonly projectId?: string;
  readonly threadId?: string;
}): FeatureBridgeContext["owner"] {
  return {
    environmentId: scope.environmentId,
    projectId: scope.projectId ?? null,
    // A thread belongs to a project; without one nothing of a thread is read.
    threadId: scope.projectId !== undefined ? (scope.threadId ?? null) : null,
  };
}

/** The releases a search queries: each one this environment runs exactly as served that
 * contributes a search source. */
/** Whether plugins may search a project: a live one, never a scratch or archived project, as web's
 * palette requires. Null while the project is unknown. */
export function pluginSearchProject(
  project: Pick<EnvironmentProject, "isScratch" | "archivedAt"> | null | undefined,
): boolean {
  return project != null && project.isScratch !== true && project.archivedAt == null;
}

export function pluginSearchAdmitted(
  config: Config,
  environmentId: string,
  contributions: ReadonlyArray<PluginRuntimeContribution>,
): ReadonlyArray<Release> {
  return admittedRuntimeReleases(config, environmentId).filter((release) =>
    contributions.some(
      (entry) =>
        entry.surface === "search.source" &&
        entry.pluginId === release.pluginId &&
        entry.releaseId === release.releaseId,
    ),
  );
}

/** The release a page's reads may use: the one this environment runs for the page's plugin. */
export function pluginPageAdmitted(
  config: Config,
  environmentId: string,
  pluginId: string,
): ReadonlyArray<Release> {
  return admittedRuntimeReleases(config, environmentId).filter(
    (release) => release.pluginId === pluginId,
  );
}

/**
 * The search mount for one scope, or null with nothing to search or no read context. A changed
 * admission or grant is a new mount, so hosts key the runtime page by it.
 */
export function pluginSearchMount(
  scope: PluginSearchScope,
  admitted: ReadonlyArray<Release>,
  feature: FeatureBridgeContext | undefined,
): SearchMount | null {
  if (admitted.length === 0 || feature === undefined) return null;
  return {
    surface: "search.source",
    scope: {
      environmentId: scope.environmentId,
      projectId: scope.projectId,
      ...(scope.threadId !== undefined && { threadId: scope.threadId }),
    },
    admitted: [...admitted],
    feature,
  };
}

export interface PluginSearchHit {
  /** Unique across sources. */
  readonly key: string;
  readonly title: string;
  readonly sourceId: string;
  /** The page the hit opens: always a served page of the source's own release. */
  readonly page: PluginRuntimeContribution;
  /** Where the hit opens, in the scope it was found in. */
  readonly target: NavigationPageTarget;
}

export interface PluginSearchState {
  /** Results arrive only for this query; the host drops older ones. */
  readonly query: string;
  /** The runtime page the results came from. A remounted page answers afresh. */
  readonly page: string;
  /** The host's number for the query sending these results. A resent query answers afresh. */
  readonly seq: number | null;
  /** The page failed or lost its connection, so no source answers until it does again. */
  readonly failed: boolean;
  readonly bySource: ReadonlyMap<string, Omit<SearchResults, "seq" | "sourceId">>;
}

export const emptyPluginSearch = (query = "", page = "", failed = false): PluginSearchState => ({
  query,
  page,
  seq: null,
  failed,
  bySource: new Map(),
});

/**
 * The state for `query` on the runtime page keyed `page`. A new query starts empty; a new page also
 * forgets the old page's failure.
 */
export function pluginSearchFor(
  state: PluginSearchState,
  query: string,
  page: string,
): PluginSearchState {
  if (state.page !== page) return emptyPluginSearch(query, page);
  return state.query === query ? state : emptyPluginSearch(query, page, state.failed);
}

/** The runtime page failed or went offline: nothing it was asked is still pending. */
export function failPluginSearch(state: PluginSearchState): PluginSearchState {
  return state.failed ? state : { ...state, failed: true };
}

/**
 * Adds a source's page of results for the current query. Results for a newer send of the query,
 * as after the page reloads, replace what the earlier send found.
 */
export function addPluginSearchResults(
  state: PluginSearchState,
  page: SearchResults,
): PluginSearchState {
  const fresh = state.seq !== page.seq;
  const previous = fresh ? undefined : state.bySource.get(page.sourceId);
  const bySource = new Map(fresh ? [] : state.bySource);
  bySource.set(page.sourceId, {
    results: [...(previous?.results ?? []), ...page.results],
    done: page.done,
    ...(page.emptyMessage !== undefined && { emptyMessage: page.emptyMessage }),
  });
  return { query: state.query, page: state.page, seq: page.seq, failed: false, bySource };
}

/**
 * The hits a client can open, in source order. A result whose page is not a served
 * `navigation.page` or live view of the source's own release is dropped. Empty messages show only
 * without hits.
 */
export function pluginSearchHits(
  state: PluginSearchState,
  mount: SearchMount,
  contributions: ReadonlyArray<PluginRuntimeContribution>,
): {
  readonly hits: ReadonlyArray<PluginSearchHit>;
  readonly emptyMessages: ReadonlyArray<string>;
  readonly pending: boolean;
  /** The runtime page failed or is offline; hits found before stay. */
  readonly failed: boolean;
} {
  const sources = contributions.filter(
    (entry) =>
      entry.surface === "search.source" &&
      mount.admitted.some(
        (release) => release.pluginId === entry.pluginId && release.releaseId === entry.releaseId,
      ),
  );
  const hits: PluginSearchHit[] = [];
  const emptyMessages: string[] = [];
  let pending = false;
  for (const source of sources) {
    const answer = state.bySource.get(source.id);
    if (!answer?.done && state.query !== "" && !state.failed) pending = true;
    if (!answer) continue;
    const ids = new Set<string>();
    for (const result of answer.results) {
      if (ids.has(result.id) || !ownedBy(result.pageId, source.pluginId)) continue;
      const page = contributions.find(
        (entry) =>
          (entry.surface === "navigation.page" || entry.surface === "screen.view") &&
          entry.id === result.pageId &&
          entry.pluginId === source.pluginId &&
          entry.releaseId === source.releaseId,
      );
      const id = navigationPageId(result.pageId);
      if (!page || !id) continue;
      ids.add(result.id);
      hits.push({
        key: JSON.stringify([source.id, result.id]),
        title: result.title,
        sourceId: source.id,
        page,
        target: {
          ...id,
          scope: mount.scope,
          ...(result.resultKey !== undefined && { resultKey: result.resultKey }),
        },
      });
    }
    if (answer.emptyMessage !== undefined) emptyMessages.push(answer.emptyMessage);
  }
  return {
    hits,
    emptyMessages: hits.length === 0 ? emptyMessages : [],
    pending,
    failed: state.failed,
  };
}

/** The plugin screen a hit opens in its live view, or null for a hit that opens a page. */
export function pluginSearchHitScreen(
  config: Config,
  { page, target }: PluginSearchHit,
): { readonly title: string; readonly target: PluginScreenTarget } | null {
  const { environmentId, projectId, threadId } = target.scope;
  if (page.surface !== "screen.view" || projectId === undefined) return null;
  const screen = pluginHostSurface(config, target.pluginId).screens.find(
    ({ localId, source }) => localId === target.pageId && source.releaseId === page.releaseId,
  );
  if (screen === undefined) return null;
  return {
    title: screen.title,
    target: {
      ...pluginSettingsTarget(screen, EnvironmentId.make(environmentId), ProjectId.make(projectId)),
      ...(threadId !== undefined && { threadId: ThreadId.make(threadId) }),
      ...(target.resultKey !== undefined && { resultKey: target.resultKey }),
    },
  };
}
