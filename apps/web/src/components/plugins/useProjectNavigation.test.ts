import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import type { ProjectNavigationProject } from "@t3tools/client-runtime/pluginRuntime/projectNavigation";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import * as FeatureOperations from "@t3tools/client-runtime/rpc/feature-operations";
import * as Runtime from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, rs } from "@rstest/core";

import { createHostFeatureClient } from "~/federation/featureClient";
import { validatePluginPageSearch } from "./pluginPageNavigation";
import { bindProjectNavigation } from "./useProjectNavigation";

const environmentId = EnvironmentId.make("owned");
const entry = { id: "tools/catalog/map", pluginId: "tools", releaseId: "r1", instanceId: 7 };
const identity = {
  pluginId: entry.pluginId,
  releaseId: entry.releaseId,
  hostApiVersion: featureHostCompatibility.hostApiVersion,
};
const survey = defineFeatureOperation({
  localId: "survey",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.String,
  output: Schema.String,
  error: Schema.String,
});
const scope = { type: "project", environmentId, projectId: "empty" } as const;
const session = {} as RpcSession;
const config = {
  environment: { environmentId },
  featurePlugins: [{ ...identity, available: true, generation: "g1", operations: [survey] }],
} as unknown as ServerConfig;

function useTestTransport() {
  const registry = {
    run: <A, E>(env: EnvironmentId, request: Effect.Effect<A, E>) => {
      expect(env).toBe(environmentId);
      return request;
    },
  } as unknown as (typeof EnvironmentRegistry.EnvironmentRegistry)["Service"];
  const runtime = Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry));
  const provide = Runtime.provideAtomRuntime;
  return rs
    .spyOn(Runtime, "provideAtomRuntime")
    .mockImplementation((atoms, original) => provide(atoms, runtime as unknown as typeof original));
}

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
    canRead: true,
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
  const { controller, admitProject, mount } = bindProjectNavigation({
    environmentId,
    entry,
    readProjects: () => state.projects,
    readPages: () => state.pages,
    isCurrent: () => state.authenticated,
    projectReads: {
      isCurrent: () => state.canRead,
      bind: (target, lifetime) =>
        createHostFeatureClient(target, session, config, true, true, lifetime).invoke,
    },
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
  return { controller, admitProject, mount, router, arrived, state, change };
}

describe("project navigation", () => {
  it("reads only a listed destination for this release without moving the page or copying a thread", async () => {
    using _transport = useTestTransport();
    using rpc = rs
      .spyOn(FeatureOperations, "invokeFeatureOperation")
      .mockReturnValue(Effect.succeed({ ok: true, value: "streets" }));
    const { controller, mount, router, change, state } = setup();
    using _mounted = { [Symbol.dispose]: mount() };
    const read = controller.readProject!;
    const rejected = { ok: false, code: "invalid-scope" };
    await expect(read(identity, survey, "", { scope })).resolves.toMatchObject(rejected);
    controller.getSnapshot();
    for (const target of [
      { ...scope, projectId: "unknown" },
      { ...scope, projectId: "foreign" },
      { ...scope, environmentId: "other" },
      { ...scope, threadId: "unexpected" },
      { environmentId, projectId: "empty", threadId: "thread" },
    ]) {
      await expect(read(identity, survey, "", { scope: target })).resolves.toMatchObject(rejected);
    }
    for (const other of [
      { ...identity, pluginId: "foreign" },
      { ...identity, releaseId: "r2" },
    ])
      await expect(read(other, survey, "", { scope })).resolves.toMatchObject(rejected);
    await expect(
      read(identity, { ...survey, scope: "thread" }, "", { scope }),
    ).resolves.toMatchObject(rejected);
    const before = router.state.location;
    await expect(read(identity, survey, "map", { scope, deadlineMs: 20_000 })).resolves.toEqual({
      ok: true,
      value: "streets",
    });
    expect(router.state.location).toBe(before);
    expect(rpc.mock.calls[0]?.[3]).toMatchObject({
      expectedSession: session,
      expectedGeneration: "g1",
      deadlineMs: 20_000,
    });
    expect(rpc.mock.calls[0]?.[3].scope).toStrictEqual(scope);
    change({
      projects: state.projects.map((p) =>
        p.id === "empty" ? { ...p, createdAt: "2026-12-01T00:00:00.000Z" } : p,
      ),
    });
    await expect(read(identity, survey, "", { scope })).resolves.toMatchObject(rejected);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it.each(["replacement", "removal", "origin", "grant", "unmount"])(
    "aborts a pending destination read on %s",
    async (reason) => {
      using _transport = useTestTransport();
      const started = Promise.withResolvers<AbortSignal>();
      using _rpc = rs.spyOn(FeatureOperations, "invokeFeatureOperation").mockReturnValue(
        Effect.callback((_resume, signal) => {
          started.resolve(signal);
        }),
      );
      const { controller, mount, change, state } = setup();
      const stop = mount();
      controller.getSnapshot();
      const pending = controller.readProject!(identity, survey, "map", { scope });
      const signal = await started.promise;
      if (reason === "replacement") {
        change({
          projects: state.projects.map((p) =>
            p.id === "empty" ? { ...p, workspaceRoot: "/replaced" } : p,
          ),
        });
      } else if (reason === "removal") {
        const projects = state.projects;
        change({ projects: projects.filter((p) => p.id !== "empty") });
        change({ projects });
      } else if (reason === "origin") change({ authenticated: false });
      else if (reason === "grant") change({ canRead: false });
      else stop();
      await expect(pending).resolves.toMatchObject({ ok: false, code: "cancelled" });
      expect(signal.aborted).toBe(true);
      if (reason !== "unmount") stop();
    },
  );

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

  it("admits only a listed project for one host action, until that project is replaced", () => {
    const { controller, admitProject, mount, change, state } = setup();
    expect(admitProject("empty")).toEqual({ status: "refused", reason: "inactive" });
    const unmount = mount();
    controller.getSnapshot();
    for (const id of ["foreign", "unlisted"])
      expect(admitProject(id)).toEqual({ status: "refused", reason: "scope-mismatch" });
    const admitted = admitProject("empty");
    if (admitted.status !== "admitted") throw new Error("The listed project was refused.");
    expect(admitted.isCurrent()).toBe(true);
    change({ projects: [...state.projects] });
    expect(admitted.isCurrent()).toBe(true);
    change({ projects: [project("origin"), project("empty", { workspaceRoot: "/replaced" })] });
    expect(admitted.isCurrent()).toBe(false);
    expect(admitProject("empty")).toEqual({ status: "refused", reason: "stale-observation" });
    controller.getSnapshot();
    expect(admitProject("empty").status).toBe("admitted");
    unmount();
    expect(admitProject("empty")).toEqual({ status: "refused", reason: "inactive" });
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
