import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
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
});
