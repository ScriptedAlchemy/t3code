import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import type { PluginSearchQuery, PluginSearchResult } from "@t3tools/plugin-api/ui";
import * as Schema from "effect/Schema";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { queryPluginSource } from "./queryPluginSource";
import {
  pluginPageLink,
  projectNavigationDestinations,
  readPluginPageResultKey,
  validatePluginPageSearch,
} from "./pluginPageNavigation";

describe("plugin page navigation", () => {
  it("discloses only admitted project labels and IDs from the owning environment", () => {
    const environmentId = EnvironmentId.make("owned");
    const projectA = {
      environmentId,
      id: ProjectId.make("a"),
      title: "Same label",
      workspaceRoot: "/private/a",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const projectB = { ...projectA, id: ProjectId.make("b") };
    const projects = [
      { ...projectA, threadId: "private-thread" },
      { ...projectB, workspaceRoot: "/private/b" },
      { ...projectA, environmentId: EnvironmentId.make("elsewhere"), title: "Never disclose" },
      { ...projectA, id: ProjectId.make("scratch"), isScratch: true as const },
      { ...projectA, id: ProjectId.make("archived"), archivedAt: "2026-01-01T00:00:00.000Z" },
    ];
    const generation = expect.any(String);
    expect(projectNavigationDestinations(environmentId, projects, false).destinations).toEqual([
      { projectId: "a", label: "Same label", generation },
      { projectId: "b", label: "Same label", generation },
    ]);
    const all = projectNavigationDestinations(environmentId, projects, true);
    expect(all.destinations).toEqual([
      { projectId: "a", label: "Same label", generation },
      { projectId: "archived", label: "Same label", generation },
      { projectId: "b", label: "Same label", generation },
    ]);
    expect([...all.incarnations.keys()].toSorted()).toEqual(["a", "archived", "b"]);
  });

  it("renews a destination generation only for a replaced root or a recreated project", () => {
    const environmentId = EnvironmentId.make("owned");
    const visited = {
      environmentId,
      id: ProjectId.make("visited"),
      title: "Visited",
      workspaceRoot: "/private/visited",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const other = { ...visited, id: ProjectId.make("other"), workspaceRoot: "/private/other" };
    let known: ReturnType<typeof projectNavigationDestinations>["incarnations"] = new Map();
    const read = (...projects: ReadonlyArray<typeof visited>) => {
      const next = projectNavigationDestinations(environmentId, projects, false, known);
      known = next.incarnations;
      return new Map<string, string>(
        next.destinations.map((item) => [item.projectId, item.generation]),
      );
    };
    const first = read(visited, other);
    const renamed = read({ ...visited, title: "Renamed" }, other);
    expect(renamed).toEqual(first);
    const replaced = read({ ...visited, workspaceRoot: "/private/replacement" }, other);
    expect(replaced.get("visited")).not.toBe(first.get("visited"));
    expect(replaced.get("other")).toBe(first.get("other"));
    const recreated = read({
      ...visited,
      workspaceRoot: "/private/replacement",
      createdAt: "2026-02-01T00:00:00.000Z",
    });
    expect(recreated.get("visited")).not.toBe(replaced.get("visited"));
    expect([...known.keys()]).toEqual(["visited"]);
    expect(read(visited, other).get("other")).not.toBe(first.get("other"));
    for (const value of [...first.values(), ...replaced.values(), ...recreated.values()])
      expect(value).not.toMatch(/private|visited|replacement|2026/);
  });

  it("retains bounded encoded destinations without expanding search result IDs", async () => {
    // 360 UTF-16 path units occupy at most 1,080 UTF-8 bytes, or 1,440 base64url characters.
    const resultKey = "decision:9007199254740991:p:" + "55WM".repeat(360);
    expect(new TextEncoder().encode(resultKey).length).toBeLessThan(1480);
    expect(readPluginPageResultKey(resultKey)).toBe(resultKey);
    expect(validatePluginPageSearch({ resultKey })).toEqual({ resultKey });
    expect(readPluginPageResultKey("x".repeat(2048))).toBe("x".repeat(2048));
    expect(readPluginPageResultKey("x".repeat(2049))).toBeUndefined();
    expect(readPluginPageResultKey("decision:1:p:../wrong")).toBeUndefined();
    const results: PluginSearchResult[] = [];
    await queryPluginSource(
      async () => ({
        results: [
          {
            id: "short-id",
            title: "Saved decision",
            destination: { pageId: "example/plugin/view", resultKey },
          },
          {
            id: "x".repeat(129),
            title: "Oversized ID",
            destination: { pageId: "example/plugin/view", resultKey },
          },
        ],
      }),
      "decision",
      {},
      new AbortController().signal,
      (page) => results.push(...page),
    );
    expect(results).toHaveLength(1);
    expect(results[0]?.destination?.resultKey).toBe(resultKey);
  });

  it("retains qualified IDs and scope across a link to settings", () => {
    const scope = validatePluginPageSearch({
      environmentId: "work",
      projectId: "a",
      threadId: "31",
    });
    expect(validatePluginPageSearch({ ...scope, privateField: "omit" })).toEqual(scope);
    expect(pluginPageLink({ id: "tools/catalog/search", kind: "settings.page" }, scope)).toEqual({
      to: "/settings/extensions/$",
      params: { _splat: "tools/catalog/search" },
      search: scope,
    });
  });

  it("resolves a scoped deep link and navigates across the two catchall routes", async () => {
    const root = createRootRoute();
    const routeTree = root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "extensions/$",
        validateSearch: validatePluginPageSearch,
      }),
      createRoute({
        getParentRoute: () => root,
        path: "settings/extensions/$",
        validateSearch: validatePluginPageSearch,
      }),
    ]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({
        initialEntries: ["/extensions/tools/catalog/search?environmentId=work&threadId=child"],
      }),
    });
    await router.load();
    const initial = router.state.matches.at(-1);
    expect(initial?.params).toMatchObject({ _splat: "tools/catalog/search" });
    const scope = validatePluginPageSearch(initial?.search ?? {});
    expect(scope).toEqual({ environmentId: "work", threadId: "child" });
    await router.navigate(
      pluginPageLink({ id: "tools/catalog/options", kind: "settings.page" }, scope),
    );
    expect(router.state.location.pathname).toBe("/settings/extensions/tools/catalog/options");
    expect(router.state.location.search).toEqual(scope);
  });

  it("drops malformed or unscoped IDs", () => {
    expect(validatePluginPageSearch({ projectId: "a", threadId: "b" })).toEqual({});
    expect(
      validatePluginPageSearch({ environmentId: "work", projectId: "x".repeat(257), threadId: [] }),
    ).toEqual({ environmentId: "work" });
  });

  it("navigates independently queried matches to distinct validated keys on the same page", async () => {
    const lookup = defineFeatureOperation({
      localId: "lookup",
      version: "1",
      scope: "thread",
      access: "read",
      input: Schema.String,
      output: Schema.Array(Schema.String),
      error: Schema.String,
    });
    const results: PluginSearchResult[] = [];
    let escaped: PluginSearchQuery | undefined;
    const scope = validatePluginPageSearch({
      environmentId: "linked",
      projectId: "project",
      threadId: "thread",
    });
    const destinationPage = "tools/catalog/search";
    const backend = async (query: string) =>
      query === "two" ? ["symbol:alpha", "symbol:beta", "../wrong"] : [];
    await queryPluginSource(
      async ({ query, invoke, scope: owned }) => {
        expect(owned).toEqual(scope);
        escaped = invoke;
        const output = await invoke(lookup, query);
        return {
          results: output.ok
            ? output.value.map((resultKey) => ({
                id: resultKey,
                title: resultKey,
                destination: { pageId: destinationPage, resultKey },
              }))
            : [],
        };
      },
      "two",
      scope,
      new AbortController().signal,
      (page) => results.push(...page),
      async (operation, query, signal) => {
        expect(operation).toBe(lookup);
        expect(signal.aborted).toBe(false);
        const value = await backend(String(query));
        const decode = Schema.decodeSync(operation.output);
        return { ok: true, value: decode(value) };
      },
    );
    expect(await escaped?.(lookup, "two")).toMatchObject({ ok: false, code: "cancelled" });
    const root = createRootRoute();
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({
          getParentRoute: () => root,
          path: "extensions/$",
          validateSearch: validatePluginPageSearch,
        }),
      ]),
      history: createMemoryHistory(),
    });
    const visited = [];
    for (const match of results) {
      if (!match.destination) throw new Error("Expected a semantic destination");
      await router.navigate(
        pluginPageLink(
          { id: match.destination.pageId, kind: "navigation.page" },
          scope,
          match.destination.resultKey,
        ),
      );
      visited.push(router.state.location.search);
    }
    expect(visited).toEqual([
      { ...scope, resultKey: "symbol:alpha" },
      { ...scope, resultKey: "symbol:beta" },
    ]);
  });
});
