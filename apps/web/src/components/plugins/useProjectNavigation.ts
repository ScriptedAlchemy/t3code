import { useLocation, useRouter } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationReadScope, EnvironmentId, ProjectId } from "@t3tools/contracts";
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
import { useLayoutEffect, useState } from "react";
import { shallow } from "zustand/shallow";

import { getUiComposition, useUiComposition } from "~/federation/uiComposition";
import { useStableCallback } from "~/hooks/useStableCallback";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject, readProjects, subscribeProjects, useProject } from "~/state/entities";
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

declare module "@tanstack/react-router" {
  interface HistoryState {
    pluginProjectNavigation?: string;
  }
}

type NavigationEntry = RegisteredPluginPage | RegisteredWorkspacePanel;
type EntryIdentity = Pick<NavigationEntry, "id" | "pluginId" | "releaseId" | "instanceId">;
type ProjectPageLink = ReturnType<typeof pluginPageLink>;

const empty: ReadonlyArray<PluginProjectDestination> = Object.freeze([]);
const inactive = { status: "refused", reason: "inactive" } as const;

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

  const controller = Object.freeze<PluginProjectNavigation>({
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
      if (!isCurrent()) return inactive;
      const { incarnations } = refresh();
      const destination = incarnations.get(projectId);
      if (!destination) return { status: "refused", reason: "scope-mismatch" };
      const previous = listed.get(projectId);
      if (previous && previous.generation !== destination.generation) {
        return { status: "refused", reason: "stale-observation" };
      }
      const pageIsCurrent = () =>
        input
          .readPages()
          .some((page) => page.id === qualifiedPageId && sameRegistration(input.entry, page));
      if (!pageIsCurrent()) return { status: "refused", reason: "unavailable" };
      const link = pluginPageLink(
        { id: qualifiedPageId },
        { environmentId: input.environmentId, projectId: ProjectId.make(projectId) },
      );
      try {
        return (
          (await input.navigate(
            link,
            () => refresh().incarnations.get(projectId) === destination && pageIsCurrent(),
          )) ?? { status: "completed" }
        );
      } catch {
        return { status: "failed" };
      }
    },
  });
  return {
    controller,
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
  readonly originCreatedAt: string | undefined;
  readonly originRoot: string | undefined;
}

function bindNavigationOwner(
  owner: NavigationOwner,
  router: ReturnType<typeof useRouter>,
  originIsCurrent: () => boolean,
  subscribeOrigin: (listener: () => void) => (() => void) | undefined,
) {
  const { entry, environmentId, projectId, registry, connection } = owner;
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
  const originProjectIsCurrent = () => {
    const project = readProject(scopeProjectRef(environmentId, projectId));
    return (
      project !== null &&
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

  return bindProjectNavigation({
    environmentId,
    entry,
    readProjects,
    readPages: () => registry.getSnapshot().pages,
    isCurrent,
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
}): PluginProjectNavigation | undefined {
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const registry = useUiComposition();
  const environmentId = input.scope.environmentId
    ? EnvironmentId.make(input.scope.environmentId)
    : null;
  const projectId = input.scope.projectId ? ProjectId.make(input.scope.projectId) : null;
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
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
  return binding.navigation?.controller;
}
