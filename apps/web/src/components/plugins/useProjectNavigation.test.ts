import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import { describe, expect, it } from "vite-plus/test";

import { validatePluginPageSearch, type ProjectNavigationProject } from "./pluginPageNavigation";
import { bindProjectNavigation } from "./useProjectNavigation";

const environmentId = EnvironmentId.make("owned");
const entry = { id: "tools/catalog/map", pluginId: "tools", releaseId: "r1", instanceId: 7 };

function page(id: string, overrides: Partial<RegisteredPluginPage> = {}): RegisteredPluginPage {
  return {
    ...entry,
    id,
    kind: "navigation.page",
    title: id,
    Component: () => null,
    ...overrides,
  };
}

function project(id: string, overrides: Partial<ProjectNavigationProject> = {}) {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/private/${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } satisfies ProjectNavigationProject;
}

/** Binds navigation for an authenticated origin page and routes opens through a real router. */
function setup() {
  const state = {
    authenticated: true,
    projects: [
      project("origin"),
      // The destination has no threads: the host projects carry none and travel needs none.
      project("empty", { title: "Empty project" }),
      project("foreign", { environmentId: EnvironmentId.make("other") }),
    ] as ReadonlyArray<ProjectNavigationProject>,
    pages: [page(entry.id), page("tools/catalog/detail")] as ReadonlyArray<RegisteredPluginPage>,
  };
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
      initialEntries: [`/extensions/${entry.id}?environmentId=owned&projectId=origin`],
    }),
  });
  const listeners = new Set<() => void>();
  const arrived: Array<boolean> = [];
  const { controller, mount } = bindProjectNavigation({
    environmentId,
    entry,
    readProjects: () => state.projects,
    readPages: () => state.pages,
    isCurrent: () => state.authenticated,
    navigate: async (link, destinationIsCurrent) => {
      await router.navigate(link);
      arrived.push(destinationIsCurrent());
    },
    subscribeChanges: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const change = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    for (const listener of listeners) listener();
  };
  return { controller, mount, router, arrived, state, change };
}

describe("project navigation", () => {
  it("opens a page of this release in a project with no threads", async () => {
    const { controller, mount, router, arrived } = setup();
    using _mounted = { [Symbol.dispose]: mount() };
    const listed = controller.getSnapshot();
    expect(listed.map((destination) => destination.projectId)).toEqual(["empty", "origin"]);

    expect(await controller.openProject("empty", entry.id)).toEqual({ status: "completed" });
    expect(router.state.location.pathname).toBe(`/extensions/${entry.id}`);
    // Exactly the fresh project scope: the origin's thread never follows.
    expect({ ...router.state.location.search }).toStrictEqual({
      environmentId,
      projectId: "empty",
    });

    expect(await controller.openProject("empty", "tools/catalog/detail")).toEqual({
      status: "completed",
    });
    expect(router.state.location.pathname).toBe("/extensions/tools/catalog/detail");
    expect(arrived).toEqual([true, true]);
  });

  it("keeps a renamed destination openable and refuses a replaced one", async () => {
    const { controller, mount, state, change } = setup();
    using _mounted = { [Symbol.dispose]: mount() };
    const [before] = controller.getSnapshot();
    expect(before).toMatchObject({ projectId: "empty", label: "Empty project" });

    change({
      projects: state.projects.map((item) =>
        item.id === "empty" ? { ...item, title: "Renamed project" } : item,
      ),
    });
    expect(await controller.openProject("empty", entry.id)).toEqual({ status: "completed" });
    const renamed = controller
      .getSnapshot()
      .find((destination) => destination.projectId === "empty");
    expect(renamed).toEqual({ ...before, label: "Renamed project" });

    // The root changes after the plugin listed the project but before it opens it.
    change({
      projects: state.projects.map((item) =>
        item.id === "empty" ? { ...item, workspaceRoot: "/private/replacement" } : item,
      ),
    });
    expect(await controller.openProject("empty", entry.id)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
  });

  it("refuses an inactive origin, a destination outside its scope and an unavailable page", async () => {
    const { controller, mount, change } = setup();
    expect(await controller.openProject("empty", entry.id)).toEqual({
      status: "refused",
      reason: "inactive",
    });
    const unmount = mount();
    const refused = (reason: string) => ({ status: "refused", reason });

    expect(await controller.openProject("unknown", entry.id)).toEqual(refused("scope-mismatch"));
    expect(await controller.openProject("foreign", entry.id)).toEqual(refused("scope-mismatch"));

    expect(await controller.openProject("empty", "tools/catalog/absent")).toEqual(
      refused("unavailable"),
    );
    for (const registration of [
      { pluginId: "other" },
      { releaseId: "r2" },
      { instanceId: entry.instanceId + 1 },
    ]) {
      change({ pages: [page("tools/catalog/detail", registration)] });
      expect(await controller.openProject("empty", "tools/catalog/detail")).toEqual(
        refused("unavailable"),
      );
    }

    change({ pages: [page(entry.id)], authenticated: false });
    expect(controller.getSnapshot()).toEqual([]);
    expect(await controller.openProject("empty", entry.id)).toEqual(refused("inactive"));
    change({ authenticated: true });
    unmount();
    expect(await controller.openProject("empty", entry.id)).toEqual(refused("inactive"));
  });
});
