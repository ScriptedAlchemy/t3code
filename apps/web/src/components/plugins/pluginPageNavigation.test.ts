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
import { queryPluginSource } from "./queryPluginSource";
import { pluginPageLink, validatePluginPageSearch } from "./pluginPageNavigation";

describe("plugin page navigation", () => {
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
