import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import type { ServerConfig } from "@t3tools/contracts/server";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { describe, expect, it } from "@rstest/core";

import type { PluginRuntimeContribution } from "./contributions.ts";
import { featureBridgeContext } from "./featureBridge.ts";
import { createPluginRuntimeHost } from "./host.ts";
import {
  navigationPageMount,
  navigationPageRouteParams,
  navigationPageTarget,
} from "./navigationPage.ts";
import type { PluginRuntimeInbound, SearchMount, SearchResults } from "./protocol.ts";
import {
  addPluginSearchResults,
  emptyPluginSearch,
  failPluginSearch,
  pluginPageAdmitted,
  pluginReadOwner,
  pluginSearchAdmitted,
  pluginSearchFor,
  pluginSearchHits,
  pluginSearchHitScreen,
  pluginSearchMount,
  pluginSearchProject,
} from "./search.ts";
import { ownedBy } from "./searchRules.ts";

const scope = { environmentId: "env", projectId: "p", threadId: "t" };
const context = (
  running: ReturnType<typeof config>,
  admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>,
) =>
  featureBridgeContext({
    owner: pluginReadOwner(scope),
    config: running,
    admitted,
    canRead: true,
    canReadFiles: false,
  });
/** A search mount as a client builds one: admission, then the bridge's context for it. */
const mountFor = (running: ReturnType<typeof config>, at = scope) => {
  const admitted = pluginSearchAdmitted(running, at.environmentId, contributions);
  return pluginSearchMount(at, admitted, context(running, admitted));
};
const plugin = (pluginId: string, releaseId = "1"): ServerFeaturePlugin => ({
  pluginId,
  releaseId,
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  generation: `${pluginId}@${releaseId}`,
  available: true,
  operations: [],
});
const config = (...plugins: ServerFeaturePlugin[]) => ({
  environment: { environmentId: EnvironmentId.make("env") } as ServerConfig["environment"],
  featurePlugins: plugins,
});
const entry = (
  pluginId: string,
  localId: string,
  surface: "search.source" | "navigation.page" | "screen.view",
  releaseId = "1",
): PluginRuntimeContribution => ({
  id: `${pluginId}/${localId}`,
  pluginId,
  releaseId,
  surface,
  title: localId,
  order: 0,
});
// TraceDecay's decision search and the page its results open, as its release declares them.
const contributions = [
  entry("tracedecay/workspace", "decision-search", "search.source"),
  entry("tracedecay/workspace", "squad", "navigation.page"),
  entry("t3/other", "find", "search.source"),
  entry("t3/other", "notes", "navigation.page"),
];

describe("plugin search", () => {
  it("searches only live projects, never a scratch or archived one, as web's palette does", () => {
    expect(pluginSearchProject({ archivedAt: null })).toBe(true);
    expect(pluginSearchProject({ archivedAt: undefined })).toBe(true);
    expect(pluginSearchProject({ archivedAt: null, isScratch: true })).toBe(false);
    expect(pluginSearchProject({ archivedAt: "2026-12-31T00:00:00.000Z" })).toBe(false);
    // An unknown project offers nothing until it loads.
    expect(pluginSearchProject(null)).toBe(false);
  });

  it("searches only releases this environment runs exactly as served", () => {
    const mount = mountFor(config(plugin("tracedecay/workspace"), plugin("t3/unrelated")));
    expect(mount).toMatchObject({
      surface: "search.source",
      scope,
      admitted: [{ pluginId: "tracedecay/workspace", releaseId: "1" }],
    });
    // The page learns only the searched plugins' declarations and the reads' owner.
    expect(mount?.feature.config.featurePlugins.map(({ pluginId }) => pluginId)).toEqual([
      "tracedecay/workspace",
    ]);
    expect(mount?.feature.owner).toEqual({ environmentId: "env", projectId: "p", threadId: "t" });
    // A different running release, another environment or no source: nothing to search.
    expect(mountFor(config(plugin("tracedecay/workspace", "2")))).toBeNull();
    expect(
      mountFor(config(plugin("tracedecay/workspace")), { ...scope, environmentId: "x" }),
    ).toBeNull();
    expect(mountFor(config(plugin("t3/unrelated")))).toBeNull();
  });

  it("opens a result only in a served page of the source's own release, in the searched scope", () => {
    const mount = mountFor(config(plugin("tracedecay/workspace"), plugin("t3/other")))!;
    let state = emptyPluginSearch("roads");
    const page = (sourceId: string, results: SearchResults["results"], done = true) =>
      (state = addPluginSearchResults(state, { seq: 0, sourceId, results, done }));
    page("tracedecay/workspace/decision-search", [
      {
        id: "d1",
        title: "docs/roads.md · revision 3",
        pageId: "tracedecay/workspace/squad",
        resultKey: "decision:3:p:ZG9jcw",
      },
      // Another plugin's page, an unknown page and a repeated ID never open.
      { id: "d2", title: "Elsewhere", pageId: "t3/other/notes" },
      { id: "d3", title: "Missing", pageId: "tracedecay/workspace/absent" },
      { id: "d1", title: "Again", pageId: "tracedecay/workspace/squad" },
    ]);
    page("t3/other/find", [], false);
    const found = pluginSearchHits(state, mount, contributions);
    expect(found.hits.map((hit) => hit.target)).toEqual([
      {
        pluginId: "tracedecay/workspace",
        pageId: "squad",
        scope,
        resultKey: "decision:3:p:ZG9jcw",
      },
    ]);
    expect(found.pending).toBe(true);
    // The target is a valid page mount for the worker's page screens.
    const target = found.hits[0]!.target;
    expect(
      navigationPageMount({
        contributionId: `${target.pluginId}/${target.pageId}`,
        scope: target.scope,
        ...(target.resultKey ? { resultKey: target.resultKey } : {}),
      }),
    ).not.toBeNull();
    // The flat route params a hit pushes read back as the same target on both mobile page screens.
    expect(navigationPageTarget(navigationPageRouteParams(target))).toEqual(target);
  });

  it("opens a result in a screen's live view with the searched thread", () => {
    const served = [...contributions, entry("tracedecay/workspace", "world", "screen.view")];
    const world = {
      ...plugin("tracedecay/workspace"),
      operations: [{ localId: "read", version: "1", scope: "project", access: "read" }],
      screens: [{ localId: "world", title: "World", operationId: "read", view: true }],
    } as ServerFeaturePlugin;
    const running = config(world);
    const result = { id: "d1", title: "Decision", pageId: "tracedecay/workspace/world" };
    const { hits } = pluginSearchHits(
      addPluginSearchResults(emptyPluginSearch("roads"), {
        seq: 0,
        sourceId: "tracedecay/workspace/decision-search",
        results: [{ ...result, resultKey: "decision:3" }],
        done: true,
      }),
      mountFor(running)!,
      served,
    );
    expect(hits.map((hit) => pluginSearchHitScreen(running, hit))).toEqual([
      {
        title: "World",
        target: {
          environmentId: "env",
          projectId: "p",
          threadId: "t",
          pluginId: "tracedecay/workspace",
          screenId: "world",
          releaseId: "1",
          generation: "tracedecay/workspace@1",
          resultKey: "decision:3",
        },
      },
    ]);
    const page = { ...hits[0]!, page: contributions[1]! };
    expect(pluginSearchHitScreen(running, page)).toBeNull();
  });

  it("stops waiting when the runtime page fails, until a page answers again", () => {
    const mount = mountFor(config(plugin("tracedecay/workspace"), plugin("t3/other")))!;
    const source = "tracedecay/workspace/decision-search";
    let state = pluginSearchFor(emptyPluginSearch(), "roads", "page-1");
    expect(pluginSearchHits(state, mount, contributions).pending).toBe(true);
    state = failPluginSearch(state);
    expect(pluginSearchHits(state, mount, contributions)).toMatchObject({
      pending: false,
      failed: true,
    });
    // The failed page answers no later query either.
    state = pluginSearchFor(state, "bridges", "page-1");
    expect(pluginSearchHits(state, mount, contributions)).toMatchObject({
      pending: false,
      failed: true,
    });
    // An answer means the page is back; a new page starts without the old one's failure.
    const answered = addPluginSearchResults(state, {
      seq: 3,
      sourceId: source,
      results: [],
      done: false,
    });
    expect(pluginSearchHits(answered, mount, contributions)).toMatchObject({
      pending: true,
      failed: false,
    });
    expect(pluginSearchFor(state, "bridges", "page-2").failed).toBe(false);
  });

  it("never keeps an earlier page's or earlier send's answers", () => {
    const mount = mountFor(config(plugin("tracedecay/workspace"), plugin("t3/other")))!;
    const source = "tracedecay/workspace/decision-search";
    const result = (id: string) => ({ id, title: id, pageId: "tracedecay/workspace/squad" });
    let state = pluginSearchFor(emptyPluginSearch(), "roads", "page-1");
    state = addPluginSearchResults(state, {
      seq: 0,
      sourceId: source,
      results: [result("old")],
      done: true,
    });
    state = addPluginSearchResults(state, {
      seq: 0,
      sourceId: "t3/other/find",
      results: [],
      done: true,
    });
    // A remount with the same query, as after a grant changes, starts empty and waits again.
    const remounted = pluginSearchFor(state, "roads", "page-2");
    expect(pluginSearchHits(remounted, mount, contributions)).toMatchObject({
      hits: [],
      pending: true,
    });
    // The same page resends the query after reloading: its first answer replaces the earlier send's.
    state = addPluginSearchResults(state, {
      seq: 1,
      sourceId: source,
      results: [result("new")],
      done: false,
    });
    const found = pluginSearchHits(state, mount, contributions);
    expect(found.hits.map((hit) => hit.title)).toEqual(["new"]);
    expect(found.pending).toBe(true);
  });

  it("gives a page's reads only its own plugin, and no thread without a project", () => {
    const running = config(plugin("tracedecay/workspace"), plugin("t3/other"));
    expect(pluginPageAdmitted(running, "env", "tracedecay/workspace")).toEqual([
      { pluginId: "tracedecay/workspace", releaseId: "1" },
    ]);
    expect(pluginPageAdmitted(running, "other", "tracedecay/workspace")).toEqual([]);
    expect(pluginReadOwner({ environmentId: "env", threadId: "t" })).toEqual({
      environmentId: "env",
      projectId: null,
      threadId: null,
    });
  });

  it("matches a plugin's own IDs exactly, never a plugin whose ID extends it", () => {
    expect(ownedBy("a/b/page", "a/b")).toBe(true);
    expect(ownedBy("a/b/c/page", "a/b")).toBe(false);
    expect(ownedBy("a/bc/page", "a/b")).toBe(false);
  });

  it("drops stale results and results the source's plugin does not own", () => {
    const sent: PluginRuntimeInbound[] = [];
    const received: Array<[SearchResults, string]> = [];
    const mount: SearchMount = {
      surface: "search.source",
      scope,
      admitted: [{ pluginId: "a/b", releaseId: "1" }],
      feature: context(config(plugin("a/b")), [{ pluginId: "a/b", releaseId: "1" }])!,
    };
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () => ({}),
      send: (message) => sent.push(message),
      onState: () => {},
      onSearchResults: (results, query) => received.push([results, query]),
    });
    const post = (seq: number, sourceId: string, pageIds: string[]) =>
      host.receive(
        JSON.stringify({
          _tag: "searchResults",
          seq,
          sourceId,
          results: pageIds.map((pageId, index) => ({ id: `r${index}`, title: "t", pageId })),
          done: true,
        }),
      );
    host.query(" first ");
    host.query("second");
    expect(sent).toEqual([
      { _tag: "query", seq: 0, query: "first" },
      { _tag: "query", seq: 1, query: "second" },
    ]);
    post(0, "a/b/find", ["a/b/page"]);
    post(1, "a/b/c/find", ["a/b/c/page"]);
    post(1, "a/b/find", ["a/b/page", "a/b/c/page", "z/z/page"]);
    expect(received).toEqual([
      [
        {
          seq: 1,
          sourceId: "a/b/find",
          results: [{ id: "r0", title: "t", pageId: "a/b/page" }],
          done: true,
        },
        "second",
      ],
    ]);
    host.dispose();
    host.query("third");
    expect(sent).toHaveLength(2);
  });
});
