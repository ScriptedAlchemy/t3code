import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FeatureClient, FeatureProjectScope } from "@t3tools/plugin-api/feature-client";
import type {
  PluginProjectDestination,
  PluginProjectNavigation,
  WorkspaceActionResult,
} from "@t3tools/plugin-api/ui";

import type { EnvironmentProject } from "../state/models.ts";
import {
  createFeatureClientLifetime,
  type FeatureClientLifetime,
} from "./featureClientLifetime.ts";

export type ProjectNavigationProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "title" | "archivedAt" | "isScratch" | "workspaceRoot" | "createdAt"
>;

type ProjectIncarnation = Pick<ProjectNavigationProject, "workspaceRoot" | "createdAt"> & {
  readonly generation: string;
};

let generations = 0;

export function projectNavigationDestinations(
  environmentId: EnvironmentId,
  projects: ReadonlyArray<ProjectNavigationProject>,
  known: ReadonlyMap<string, ProjectIncarnation> = new Map(),
) {
  const incarnations = new Map<string, ProjectIncarnation>();
  const destinations = projects
    .filter(
      (project) =>
        project.environmentId === environmentId && !project.isScratch && project.archivedAt == null,
    )
    .map((project) => {
      const prior = known.get(project.id);
      const incarnation =
        prior?.workspaceRoot === project.workspaceRoot && prior.createdAt === project.createdAt
          ? prior
          : {
              workspaceRoot: project.workspaceRoot,
              createdAt: project.createdAt,
              generation: `generation-${++generations}`,
            };
      incarnations.set(project.id, incarnation);
      return { projectId: project.id, label: project.title, generation: incarnation.generation };
    })
    .sort((a, b) => a.label.localeCompare(b.label) || a.projectId.localeCompare(b.projectId));
  return { destinations, incarnations };
}

/** One listed project a host action may use. `isCurrent` outlives the surface that asked. */
export type ProjectAdmission =
  | {
      readonly status: "admitted";
      readonly projectId: ProjectId;
      readonly isCurrent: () => boolean;
    }
  | Extract<WorkspaceActionResult, { status: "refused" }>;
export type AdmitProject = (projectId: string) => ProjectAdmission;

const empty: ReadonlyArray<PluginProjectDestination> = Object.freeze([]);

/**
 * The listed projects one plugin surface may name, and its reads in them. Every client admits a
 * project, and a read of one, through this. A surface may use only the incarnation last disclosed
 * to it, so a project replaced since then is refused until the surface reads the list again.
 */
export function bindProjectAccess(input: {
  readonly environmentId: EnvironmentId;
  /** The release the surface belongs to. */
  readonly entry: { readonly pluginId: string; readonly releaseId: string };
  readonly readProjects: () => ReadonlyArray<ProjectNavigationProject>;
  readonly isCurrent: () => boolean;
  readonly projectReads?: {
    readonly isCurrent: () => boolean;
    readonly bind: (
      scope: FeatureProjectScope,
      lifetime: FeatureClientLifetime,
    ) => FeatureClient["invoke"];
  };
  readonly subscribeChanges: (listener: () => void) => () => void;
}) {
  let active = false;
  let source: ReadonlyArray<ProjectNavigationProject> | undefined;
  let current = projectNavigationDestinations(input.environmentId, []);
  let listed = current.incarnations;
  let snapshot = empty;
  const listeners = new Set<() => void>();
  const refresh = () => {
    const projects = input.readProjects();
    if (projects !== source) {
      source = projects;
      current = projectNavigationDestinations(input.environmentId, projects, current.incarnations);
    }
    return current;
  };
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const isCurrent = () => active && input.isCurrent();
  const admitProject: AdmitProject = (projectId) => {
    if (!isCurrent()) return { status: "refused", reason: "inactive" };
    const destination = refresh().incarnations.get(projectId);
    if (!destination) return { status: "refused", reason: "scope-mismatch" };
    const previous = listed.get(projectId);
    if (previous && previous.generation !== destination.generation)
      return { status: "refused", reason: "stale-observation" };
    return {
      status: "admitted",
      projectId: ProjectId.make(projectId),
      isCurrent: () => refresh().incarnations.get(projectId) === destination,
    };
  };

  const access = input.projectReads;
  const readProject: FeatureClient["invoke"] = async (identity, operation, payload, options) => {
    const scope = { ...options.scope };
    const release = { ...identity };
    const refused = { ok: false, code: "invalid-scope", retryable: false } as const;
    if (
      !access ||
      !isCurrent() ||
      !access.isCurrent() ||
      "threadId" in scope ||
      scope.type !== "project" ||
      scope.environmentId !== input.environmentId ||
      operation.scope !== "project" ||
      operation.access !== "read" ||
      release.pluginId !== input.entry.pluginId ||
      release.releaseId !== input.entry.releaseId
    )
      return refused;
    // A retained reader may only use the incarnation last disclosed to its owner.
    const destination = listed.get(scope.projectId);
    if (!destination || refresh().incarnations.get(scope.projectId) !== destination) return refused;
    const lifetime = createFeatureClientLifetime(
      () =>
        isCurrent() &&
        access.isCurrent() &&
        refresh().incarnations.get(scope.projectId) === destination,
    );
    const revoke = () => {
      if (!lifetime.isActive()) lifetime.dispose();
    };
    listeners.add(revoke);
    try {
      const invoke = access.bind(scope, lifetime);
      const result = await invoke(release, operation, payload, { ...options, scope });
      return lifetime.isActive() ? result : { ok: false, code: "cancelled", retryable: false };
    } finally {
      listeners.delete(revoke);
      lifetime.dispose();
    }
  };

  const projects = Object.freeze<
    Pick<PluginProjectNavigation, "getSnapshot" | "subscribe" | "readProject">
  >({
    ...(access && { readProject }),
    getSnapshot: () => {
      if (!isCurrent()) return empty;
      const { destinations, incarnations } = refresh();
      listed = incarnations;
      if (
        destinations.length !== snapshot.length ||
        destinations.some(
          (project, index) =>
            project.projectId !== snapshot[index]?.projectId ||
            project.label !== snapshot[index]?.label ||
            project.generation !== snapshot[index]?.generation,
        )
      ) {
        snapshot = Object.freeze(destinations.map((project) => Object.freeze(project)));
      }
      return snapshot;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });
  return {
    projects,
    admitProject,
    mount: () => {
      active = true;
      refresh();
      const stop = input.subscribeChanges(() => {
        refresh();
        notify();
      });
      notify();
      return () => {
        active = false;
        stop();
        notify();
      };
    },
  };
}

export type ProjectAccess = ReturnType<typeof bindProjectAccess>;
