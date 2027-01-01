import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@rstest/core";

import {
  pluginPageLink,
  pluginPaletteScope,
  validatePluginPageSearch,
} from "./pluginPageNavigation";

const environmentId = EnvironmentId.make("owned");

describe("plugin page navigation", () => {
  it("links a page to the extensions route and keeps only supported scope IDs", () => {
    const scope = validatePluginPageSearch({
      environmentId: "work",
      projectId: "a",
      threadId: "31",
      resultKey: "bad key",
    });
    expect(scope).toEqual({ environmentId: "work", projectId: "a", threadId: "31" });
    expect(validatePluginPageSearch({ ...scope, privateField: "omit" })).toEqual(scope);
    expect(pluginPageLink({ id: "tools/catalog/search" }, scope)).toEqual({
      to: "/extensions/$",
      params: { _splat: "tools/catalog/search" },
      search: scope,
    });
    expect(pluginPageLink({ id: "tools/catalog/search" })).toEqual({
      to: "/extensions/$",
      params: { _splat: "tools/catalog/search" },
    });
  });

  it("resolves a scoped deep link and navigates to another page in the same scope", async () => {
    const root = createRootRoute();
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({
          getParentRoute: () => root,
          path: "extensions/$",
          validateSearch: validatePluginPageSearch,
        }),
      ]),
      history: createMemoryHistory({
        initialEntries: [
          "/extensions/tools/catalog/search?environmentId=work&threadId=child&resultKey=x",
        ],
      }),
    });
    await router.load();
    const initial = router.state.matches.at(-1);
    expect(initial?.params).toMatchObject({ _splat: "tools/catalog/search" });
    const scope = validatePluginPageSearch(initial?.search ?? {});
    expect(scope).toEqual({ environmentId: "work", threadId: "child" });
    await router.navigate(pluginPageLink({ id: "tools/catalog/options" }, scope));
    expect(router.state.location.pathname).toBe("/extensions/tools/catalog/options");
    expect(router.state.location.search).toEqual(scope);
  });

  it("round-trips an opaque result only for its scoped destination", () => {
    const page = { id: "tools/catalog/search" };
    const scope = { environmentId: "work", projectId: "a", threadId: "31" };
    const resultKey = "decision:9:p:c3JjL2FoZWFkLnRz";
    const link = pluginPageLink(page, scope, resultKey);
    expect(link.search).toEqual({ ...scope, resultKey });
    expect(validatePluginPageSearch(link.search ?? {})).toEqual({ ...scope, resultKey });
    expect(pluginPageLink(page, { ...scope, resultKey } as typeof scope).search).toEqual(scope);
    expect(validatePluginPageSearch({ environmentId: "work", resultKey })).toEqual({
      environmentId: "work",
    });
  });

  it("does not send a pending thread's query to the default or a previously loaded project", () => {
    const fallback = { environmentId, projectId: ProjectId.make("fallback") };
    const threadRef = { environmentId, threadId: ThreadId.make("owner") };
    const loading = {
      extensionLocation: undefined,
      route: { kind: "server", threadRef } as const,
      activeThread: null,
      activeDraftThread: fallback,
      defaultProjectRef: fallback,
    };
    expect(pluginPaletteScope(loading)).toBeUndefined();
    expect(
      pluginPaletteScope({
        ...loading,
        activeThread: { ...fallback, id: ThreadId.make("previous") },
      }),
    ).toBeUndefined();
    expect(pluginPaletteScope({ ...loading, route: null })).toEqual(fallback);
  });

  it("drops malformed or unscoped IDs", () => {
    expect(validatePluginPageSearch({ projectId: "a", threadId: "b" })).toEqual({});
    expect(
      validatePluginPageSearch({ environmentId: "work", projectId: "x".repeat(257), threadId: [] }),
    ).toEqual({ environmentId: "work" });
    expect(validatePluginPageSearch({ environmentId: " work", projectId: "a" })).toEqual({});
  });
});
