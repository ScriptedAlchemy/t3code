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
  projectNavigationDestinations,
  validatePluginPageSearch,
  type ProjectNavigationProject,
} from "./pluginPageNavigation";

const environmentId = EnvironmentId.make("owned");

function project(id: string, overrides: Partial<ProjectNavigationProject> = {}) {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: "Same label",
    workspaceRoot: `/private/${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } satisfies ProjectNavigationProject;
}

describe("plugin page navigation", () => {
  it("discloses only admitted project labels and IDs from the owning environment", () => {
    const projects = [
      project("b"),
      { ...project("a"), threadId: "private-thread" },
      project("z", { title: "Earlier label" }),
      project("elsewhere", { environmentId: EnvironmentId.make("other"), title: "Never" }),
      project("scratch", { isScratch: true }),
      project("archived", { archivedAt: "2026-01-02T00:00:00.000Z" }),
    ];
    const generation = expect.any(String);
    const { destinations, incarnations } = projectNavigationDestinations(environmentId, projects);
    // Strict equality rejects any extra public field such as a root, thread or timestamp.
    expect(destinations).toStrictEqual([
      { projectId: "z", label: "Earlier label", generation },
      { projectId: "a", label: "Same label", generation },
      { projectId: "b", label: "Same label", generation },
    ]);
    expect([...incarnations.keys()].toSorted()).toEqual(["a", "b", "z"]);
  });

  it("renews a destination generation only for a replaced root or a recreated project", () => {
    const visited = project("visited", { title: "Visited" });
    const other = project("other");
    let known: ReturnType<typeof projectNavigationDestinations>["incarnations"] = new Map();
    const read = (...projects: ReadonlyArray<ProjectNavigationProject>) => {
      const next = projectNavigationDestinations(environmentId, projects, known);
      known = next.incarnations;
      return new Map<string, string | undefined>(
        next.destinations.map((item) => [item.projectId, item.generation]),
      );
    };
    const first = read(visited, other);
    expect(read({ ...visited, title: "Renamed" }, other)).toEqual(first);
    const replaced = read({ ...visited, workspaceRoot: "/private/replacement" }, other);
    expect(replaced.get("visited")).not.toBe(first.get("visited"));
    expect(replaced.get("other")).toBe(first.get("other"));
    const recreated = read({
      ...visited,
      workspaceRoot: "/private/replacement",
      createdAt: "2026-02-01T00:00:00.000Z",
    });
    expect(recreated.get("visited")).not.toBe(replaced.get("visited"));
    // A retired ID is forgotten, so its return under the same root is a new incarnation.
    expect([...known.keys()]).toEqual(["visited"]);
    expect(read(visited, other).get("other")).not.toBe(first.get("other"));
    for (const value of [...first.values(), ...replaced.values(), ...recreated.values()])
      expect(value).not.toMatch(/private|visited|replacement/);
  });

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
