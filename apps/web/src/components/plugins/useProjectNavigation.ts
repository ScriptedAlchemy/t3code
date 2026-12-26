import { useAtomValue } from "@effect/atom-react";
import { useLocation, useRouter } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FeatureClient, FeatureProjectScope } from "@t3tools/plugin-api/feature-client";
import type {
  PluginPageScope,
  PluginProjectDestination,
  PluginProjectNavigation,
  WorkspaceActionResult,
} from "@t3tools/plugin-api/ui";
import type {
  RegisteredPluginPage,
  RegisteredWorkspacePanel,
} from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useLayoutEffect, useState } from "react";
import { shallow } from "zustand/shallow";

import { createHostFeatureClient } from "~/federation/featureClient";
import {
  createFeatureClientLifetime,
  type FeatureClientLifetime,
} from "~/federation/featureClientLifetime";
import { getUiComposition, useUiComposition } from "~/federation/uiComposition";
import { useStableCallback } from "~/hooks/useStableCallback";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject, readProjects, subscribeProjects, useProject } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentThreadDetails } from "~/state/threads";
import {
  environmentSession,
  readEnvironmentScope,
  readPreparedConnection,
  useEnvironmentScope,
  usePreparedConnection,
} from "~/state/session";
import {
  pluginPageLink,
  projectNavigationDestinations,
  type ProjectNavigationProject,
} from "./pluginPageNavigation";
import { isThreadConnected } from "./requestDecision";
import {
  readRuntimeRequestSession,
  workspaceRuntimeRequestGeneration,
} from "./workspaceRuntimeRequests";

declare module "@tanstack/react-router" {
  interface HistoryState {
    pluginProjectNavigation?: string;
  }
}

type NavigationEntry = RegisteredPluginPage | RegisteredWorkspacePanel;
type EntryIdentity = Pick<NavigationEntry, "id" | "pluginId" | "releaseId" | "instanceId">;
type ProjectPageLink = ReturnType<typeof pluginPageLink>;

/** One listed project a host action may use. `isCurrent` outlives the page that asked. */
export type ProjectAdmission =
  | {
      readonly status: "admitted";
      readonly projectId: ProjectId;
      readonly isCurrent: () => boolean;
    }
  | Extract<WorkspaceActionResult, { status: "refused" }>;
export type AdmitProject = (projectId: string) => ProjectAdmission;

const refuseOtherProjects: AdmitProject = () => ({
  status: "refused",
  reason: "scope-mismatch",
});

const empty: ReadonlyArray<PluginProjectDestination> = Object.freeze([]);
const inactive = { status: "refused", reason: "inactive" } as const;
const noSession: ReturnType<typeof environmentSession.transportSessionAtom> = Atom.make(
  AsyncResult.success(Option.none()),
);

function sameRegistration(entry: EntryIdentity, candidate: EntryIdentity) {
  return (
    candidate.pluginId === entry.pluginId &&
    candidate.releaseId === entry.releaseId &&
    candidate.instanceId === entry.instanceId
  );
}

export function bindProjectNavigation(input: {
  readonly environmentId: EnvironmentId;
  readonly entry: EntryIdentity;
  readonly readProjects: () => ReadonlyArray<ProjectNavigationProject>;
  readonly readPages: () => ReadonlyArray<RegisteredPluginPage>;
  readonly isCurrent: () => boolean;
  readonly projectReads?: {
    readonly isCurrent: () => boolean;
    readonly bind: (
      scope: FeatureProjectScope,
      lifetime: FeatureClientLifetime,
    ) => FeatureClient["invoke"];
  };
  readonly navigate: (
    link: ProjectPageLink,
    destinationIsCurrent: () => boolean,
  ) => Promise<WorkspaceActionResult | void>;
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
    if (!isCurrent()) return inactive;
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

  const controller = Object.freeze<PluginProjectNavigation>({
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
    openProject: async (projectId, qualifiedPageId) => {
      const destination = admitProject(projectId);
      if (destination.status === "refused") return destination;
      const pageIsCurrent = () =>
        input
          .readPages()
          .some((page) => page.id === qualifiedPageId && sameRegistration(input.entry, page));
      if (!pageIsCurrent()) return { status: "refused", reason: "unavailable" };
      const link = pluginPageLink(
        { id: qualifiedPageId },
        { environmentId: input.environmentId, projectId: destination.projectId },
      );
      try {
        return (
          (await input.navigate(link, () => destination.isCurrent() && pageIsCurrent())) ?? {
            status: "completed",
          }
        );
      } catch {
        return { status: "failed" };
      }
    },
  });
  return {
    controller,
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

interface NavigationOwner {
  readonly entry: NavigationEntry | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: string | undefined;
  readonly href: string;
  readonly registry: ReturnType<typeof getUiComposition>;
  readonly connection: ReturnType<typeof readPreparedConnection>;
  readonly canRead: boolean;
  readonly canReadFiles: boolean;
  readonly session: ReturnType<typeof readRuntimeRequestSession>;
  readonly generation: string | null;
  readonly originCreatedAt: string | undefined;
  readonly originRoot: string | undefined;
}

function bindNavigationOwner(
  owner: NavigationOwner,
  router: ReturnType<typeof useRouter>,
  originIsCurrent: () => boolean,
  subscribeOrigin: (listener: () => void) => (() => void) | undefined,
) {
  const { entry, environmentId, projectId, registry, connection, session, generation } = owner;
  if (
    !entry ||
    !environmentId ||
    !projectId ||
    !connection ||
    !owner.canRead ||
    owner.originRoot === undefined
  ) {
    return undefined;
  }

  const hostIsCurrent = () => {
    if (
      readPreparedConnection(environmentId) !== connection ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope) ||
      getUiComposition() !== registry
    ) {
      return false;
    }
    const { pages, workspacePanels } = registry.getSnapshot();
    return ("kind" in entry ? pages : workspacePanels).some(
      (candidate) => candidate.id === entry.id && sameRegistration(entry, candidate),
    );
  };
  const thread =
    owner.threadId === undefined
      ? null
      : scopeThreadRef(environmentId, ThreadId.make(owner.threadId));
  const originThreadIsCurrent = () => {
    if (!thread) return true;
    const source = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(thread))?.projection
      .thread;
    return (
      source?.projectId === projectId &&
      source.deletedAt === null &&
      isThreadConnected(appAtomRegistry.get(environmentThreadDetails.statusAtom(thread)))
    );
  };
  const originProjectIsCurrent = () => {
    const project = readProject(scopeProjectRef(environmentId, projectId));
    return (
      project !== null &&
      originThreadIsCurrent() &&
      !project.isScratch &&
      project.archivedAt == null &&
      project.createdAt === owner.originCreatedAt &&
      project.workspaceRoot === owner.originRoot
    );
  };
  const isCurrent = () =>
    router.latestLocation.href === owner.href &&
    originIsCurrent() &&
    hostIsCurrent() &&
    originProjectIsCurrent();

  const config = serverEnvironment.configValueAtom(environmentId);
  return bindProjectNavigation({
    environmentId,
    entry,
    readProjects,
    readPages: () => registry.getSnapshot().pages,
    isCurrent,
    ...(session &&
      generation &&
      owner.canReadFiles && {
        projectReads: {
          isCurrent: () =>
            readRuntimeRequestSession(environmentId) === session &&
            readEnvironmentScope(environmentId, AuthFilesystemReadScope) &&
            workspaceRuntimeRequestGeneration(
              appAtomRegistry.get(config),
              { environmentId },
              entry,
            ) === generation,
          bind: (scope, lifetime) =>
            createHostFeatureClient(
              scope,
              session,
              appAtomRegistry.get(config),
              true,
              true,
              lifetime,
              false,
              undefined,
              entry.pluginId,
            ).invoke,
        },
      }),
    navigate: async (link, destinationIsCurrent) => {
      const activation = randomUUID();
      const target = { ...link, hash: "" };
      const targetHref = router.buildLocation(target).href;
      await router.navigate({ ...target, state: { pluginProjectNavigation: activation } });
      if (
        router.history.location.state.pluginProjectNavigation !== activation ||
        router.latestLocation.href !== targetHref
      ) {
        return inactive;
      }
      if (hostIsCurrent() && destinationIsCurrent()) return { status: "completed" };
      // Undo only this travel if its target was revoked during the route change.
      if (hostIsCurrent() && originProjectIsCurrent()) {
        await router.navigate({ href: owner.href, replace: true });
      } else {
        await router.navigate({ to: "/", replace: true });
      }
      return inactive;
    },
    subscribeChanges: (listener) => {
      const stops = [
        subscribeOrigin(listener),
        subscribeProjects(listener),
        registry.subscribe(listener),
        appAtomRegistry.subscribe(config, listener),
        appAtomRegistry.subscribe(environmentSession.transportSessionAtom(environmentId), listener),
        ...(thread
          ? [
              appAtomRegistry.subscribe(environmentThreadDetails.statusAtom(thread), listener),
              appAtomRegistry.subscribe(environmentThreadDetails.quietThreadAtom(thread), listener),
            ]
          : []),
        appAtomRegistry.subscribe(environmentSession.sessionStateAtom(environmentId), listener),
        appAtomRegistry.subscribe(
          environmentSession.preparedConnectionValueAtom(environmentId),
          listener,
        ),
      ];
      return () => {
        for (const stop of stops) stop?.();
      };
    },
  });
}

export function useProjectNavigation(input: {
  readonly entry: NavigationEntry | undefined;
  readonly scope: PluginPageScope;
  readonly originIsCurrent: () => boolean;
  readonly subscribeOrigin?: (listener: () => void) => () => void;
}): {
  readonly projectNavigation: PluginProjectNavigation | undefined;
  readonly admitProject: AdmitProject;
} {
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const registry = useUiComposition();
  const environmentId = input.scope.environmentId
    ? EnvironmentId.make(input.scope.environmentId)
    : null;
  const projectId = input.scope.projectId ? ProjectId.make(input.scope.projectId) : null;
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const session = useAtomValue(
    environmentId ? environmentSession.transportSessionAtom(environmentId) : noSession,
    (result) => Option.getOrNull(AsyncResult.getOrElse(result, () => Option.none())),
  );
  const generation = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    input.entry && environmentId
      ? workspaceRuntimeRequestGeneration(config, { environmentId }, input.entry)
      : null,
  );
  const project = useProject(environmentId && projectId ? { environmentId, projectId } : null);
  const originIsCurrent = useStableCallback(input.originIsCurrent);
  const subscribeOrigin = useStableCallback((listener: () => void) =>
    input.subscribeOrigin?.(listener),
  );
  const key: NavigationOwner = {
    entry: input.entry,
    environmentId,
    projectId,
    threadId: input.scope.threadId,
    href,
    registry,
    connection,
    canRead,
    canReadFiles,
    session,
    generation,
    originCreatedAt: project?.createdAt,
    originRoot: project?.workspaceRoot,
  };
  const bind = () => ({
    key,
    navigation: bindNavigationOwner(key, router, originIsCurrent, subscribeOrigin),
  });
  const [binding, setBinding] = useState(bind);
  if (!shallow(binding.key, key)) setBinding(bind());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revoke retained navigation when its mounted scope, session or release changes
  useLayoutEffect(() => binding.navigation?.mount(), [binding]);
  return {
    projectNavigation: binding.navigation?.controller,
    admitProject: binding.navigation?.admitProject ?? refuseOtherProjects,
  };
}
