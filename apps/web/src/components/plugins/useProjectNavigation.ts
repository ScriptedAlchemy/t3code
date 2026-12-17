import { useAtomValue } from "@effect/atom-react";
import { useLocation, useRouter } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationReadScope, ProjectId } from "@t3tools/contracts";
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
import { AsyncResult, Atom } from "effect/reactivity";
import { useLayoutEffect, useState } from "react";
import { shallow } from "zustand/shallow";

import {
  getWebServiceContainer,
  getUiComposition,
  readProjectWorkerExecutionEvidence,
  useUiComposition,
} from "~/federation/uiComposition";
import { createHostFeatureClient } from "~/federation/featureClient";
import { createFeatureClientLifetime } from "~/federation/featureClientLifetime";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject, readProjects, subscribeProjects, useProject } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import {
  environmentSession,
  readEnvironmentScope,
  readPreparedConnection,
  useEnvironmentScope,
  usePreparedConnection,
} from "~/state/session";
import { pluginPageLink, projectNavigationDestinations } from "./pluginPageNavigation";
import {
  readRuntimeRequestSession,
  workspaceRuntimeRequestGeneration,
} from "./workspaceRuntimeRequests";

declare module "@tanstack/react-router" {
  interface HistoryState {
    pluginProjectNavigation?: string;
  }
}

const empty: ReadonlyArray<PluginProjectDestination> = Object.freeze([]);
const inactive = { status: "refused", reason: "inactive" } as const;
const noSession: ReturnType<typeof environmentSession.transportSessionAtom> = Atom.make(
  AsyncResult.success(Option.none()),
);

interface NavigationOwner {
  readonly entry: RegisteredPluginPage | RegisteredWorkspacePanel | undefined;
  readonly environmentId: PluginPageScope["environmentId"];
  readonly projectId: PluginPageScope["projectId"];
  readonly threadId: PluginPageScope["threadId"];
  readonly href: string;
  readonly location: ReturnType<typeof useRouter>["state"]["location"];
  readonly registry: ReturnType<typeof getUiComposition>;
  readonly connection: ReturnType<typeof readPreparedConnection>;
  readonly session: ReturnType<typeof readRuntimeRequestSession>;
  readonly generation: string | null;
  readonly canRead: boolean;
  readonly originCreatedAt: NonNullable<ReturnType<typeof readProject>>["createdAt"] | undefined;
  readonly originRoot: string | undefined;
}

function bindProjectNavigation(
  owner: NavigationOwner,
  router: ReturnType<typeof useRouter>,
  originIsCurrent: () => boolean,
  subscribeOrigin?: (listener: () => void) => () => void,
) {
  const { entry, environmentId, projectId, registry, connection, session, generation } = owner;
  const evidence = entry && readProjectWorkerExecutionEvidence(entry.instanceId);
  if (
    !entry ||
    ("kind" in entry && entry.kind !== "navigation.page") ||
    !environmentId ||
    !projectId ||
    !connection ||
    !session ||
    !generation ||
    !owner.canRead ||
    !evidence ||
    owner.originRoot === undefined
  )
    return undefined;

  let active = false;
  let snapshot = empty;
  let sourceProjects: ReturnType<typeof readProjects> | undefined;
  let incarnations: ReturnType<typeof projectNavigationDestinations>["incarnations"] = new Map();
  const listeners = new Set<() => void>();
  const subscriptions = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const hostIsCurrent = () =>
    readPreparedConnection(environmentId) === connection &&
    readRuntimeRequestSession(environmentId) === session &&
    readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
    getUiComposition() === registry &&
    readProjectWorkerExecutionEvidence(entry.instanceId) === evidence &&
    workspaceRuntimeRequestGeneration(
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
      { environmentId },
      entry,
    ) === generation &&
    [...registry.getSnapshot().pages, ...registry.getSnapshot().workspacePanels].some(
      (candidate) => candidate.id === entry.id && candidate.instanceId === entry.instanceId,
    );
  const eligible = (destinationId: string) => {
    const project = readProject(scopeProjectRef(environmentId, ProjectId.make(destinationId)));
    return project !== null &&
      !project.isScratch &&
      (project.archivedAt == null || evidence.includeArchived)
      ? project
      : null;
  };
  const isCurrent = () => {
    const origin = eligible(projectId);
    return (
      active &&
      router.latestLocation.href === owner.href &&
      originIsCurrent() &&
      hostIsCurrent() &&
      origin?.createdAt === owner.originCreatedAt &&
      origin?.workspaceRoot === owner.originRoot
    );
  };
  const controller = Object.freeze<PluginProjectNavigation>({
    getSnapshot: () => {
      if (!isCurrent()) return empty;
      const projects = readProjects();
      if (projects === sourceProjects) return snapshot;
      sourceProjects = projects;
      const { destinations: next, incarnations: admitted } = projectNavigationDestinations(
        environmentId,
        projects,
        evidence.includeArchived,
        incarnations,
      );
      incarnations = admitted;
      if (
        next.length !== snapshot.length ||
        next.some(
          (project, index) =>
            project.projectId !== snapshot[index]?.projectId ||
            project.label !== snapshot[index]?.label ||
            project.generation !== snapshot[index]?.generation,
        )
      )
        snapshot = Object.freeze(next.map((project) => Object.freeze(project)));
      return snapshot;
    },
    subscribe: (listener: () => void) => {
      if (!active) return () => {};
      listeners.add(listener);
      const stops = [
        ...(subscribeOrigin ? [subscribeOrigin(listener)] : []),
        subscribeProjects(listener),
        registry.subscribe(listener),
        appAtomRegistry.subscribe(environmentSession.sessionStateAtom(environmentId), listener),
        appAtomRegistry.subscribe(environmentSession.transportSessionAtom(environmentId), listener),
        appAtomRegistry.subscribe(
          environmentSession.preparedConnectionValueAtom(environmentId),
          listener,
        ),
        appAtomRegistry.subscribe(serverEnvironment.configValueAtom(environmentId), listener),
      ];
      const unsubscribe = () => {
        if (!subscriptions.delete(unsubscribe)) return;
        listeners.delete(listener);
        for (const stop of stops) stop();
      };
      subscriptions.add(unsubscribe);
      return unsubscribe;
    },
    readProject: async (identity, operation, input, options) => {
      const { scope } = options;
      const refused = { ok: false, code: "invalid-scope", retryable: false } as const;
      if (
        "threadId" in scope ||
        scope.type !== "project" ||
        scope.environmentId !== environmentId ||
        identity.pluginId !== entry.pluginId ||
        identity.releaseId !== entry.releaseId ||
        !controller.getSnapshot().some((item) => item.projectId === scope.projectId)
      )
        return refused;
      const destination = eligible(scope.projectId);
      if (!destination) return refused;
      const current = () => {
        const target = eligible(scope.projectId);
        return (
          isCurrent() &&
          target !== null &&
          target.createdAt === destination.createdAt &&
          target.workspaceRoot === destination.workspaceRoot
        );
      };
      const lifetime = createFeatureClientLifetime(current);
      const stop = controller.subscribe(() => {
        if (!current()) lifetime.dispose();
      });
      subscriptions.add(lifetime.dispose);
      try {
        const client = createHostFeatureClient(
          { environmentId, projectId: scope.projectId, threadId: null },
          session,
          appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
          owner.canRead,
          false,
          lifetime,
          getWebServiceContainer(),
        );
        const result = await client.invoke(identity, operation, input, options);
        return lifetime.isActive() ? result : refused;
      } finally {
        stop();
        subscriptions.delete(lifetime.dispose);
        lifetime.dispose();
      }
    },
    openProject: async (destinationId, qualifiedPageId): Promise<WorkspaceActionResult> => {
      if (!isCurrent()) return inactive;
      const destination = controller.getSnapshot().find((item) => item.projectId === destinationId);
      const page = registry
        .getSnapshot()
        .pages.find((candidate) => candidate.id === qualifiedPageId);
      if (
        !page ||
        page.kind !== "navigation.page" ||
        page.pluginId !== entry.pluginId ||
        page.releaseId !== entry.releaseId ||
        page.instanceId !== entry.instanceId ||
        ("kind" in entry && page.id !== entry.id)
      )
        return { status: "refused", reason: "scope-mismatch" };
      const targetProject = destination && eligible(destination.projectId);
      if (!destination || !targetProject) return { status: "refused", reason: "unavailable" };
      const pageIsCurrent = () =>
        registry
          .getSnapshot()
          .pages.some(
            (candidate) => candidate.id === page.id && candidate.instanceId === page.instanceId,
          );
      const activation = randomUUID();
      const target = {
        ...pluginPageLink(page, {
          environmentId,
          projectId: ProjectId.make(destination.projectId),
        }),
        hash: "",
      };
      const targetHref = router.buildLocation(target).href;
      const result = await router
        .navigate({ ...target, state: { pluginProjectNavigation: activation } })
        .then(
          () => true,
          () => false,
        );
      if (!result) return { status: "failed" };
      if (
        router.history.location.state.pluginProjectNavigation !== activation ||
        router.latestLocation.href !== targetHref
      )
        return inactive;
      const currentTarget = eligible(destination.projectId);
      if (
        hostIsCurrent() &&
        pageIsCurrent() &&
        currentTarget?.createdAt === targetProject.createdAt &&
        currentTarget?.workspaceRoot === targetProject.workspaceRoot
      )
        return { status: "completed" };
      // A revoked destination must not retain the page reached by this navigation.
      const origin = eligible(projectId);
      const restored = await router
        .navigate({
          ...(hostIsCurrent() &&
          pageIsCurrent() &&
          origin?.createdAt === owner.originCreatedAt &&
          origin?.workspaceRoot === owner.originRoot
            ? pluginPageLink(page, { environmentId, projectId })
            : { to: "/" as const }),
          replace: true,
        })
        .then(
          () => true,
          () => false,
        );
      return restored ? inactive : { status: "failed" };
    },
  });
  return {
    controller,
    mount: () => {
      active = true;
      notify();
      return () => {
        active = false;
        sourceProjects = undefined;
        incarnations = new Map();
        snapshot = empty;
        notify();
        for (const unsubscribe of subscriptions) unsubscribe();
        subscriptions.clear();
      };
    },
  };
}

export function useProjectNavigation(input: {
  readonly entry: RegisteredPluginPage | RegisteredWorkspacePanel | undefined;
  readonly scope: PluginPageScope;
  readonly originIsCurrent: () => boolean;
  readonly subscribeOrigin?: (listener: () => void) => () => void;
}): PluginProjectNavigation | undefined {
  const router = useRouter();
  const location = useLocation();
  const href = location.href;
  const registry = useUiComposition();
  const { environmentId, projectId, threadId } = input.scope;
  const connection = Option.getOrNull(usePreparedConnection(environmentId ?? null));
  const session = useAtomValue(
    environmentId ? environmentSession.transportSessionAtom(environmentId) : noSession,
    (result) => Option.getOrNull(AsyncResult.getOrElse(result, () => Option.none())),
  );
  const canRead = useEnvironmentScope(environmentId ?? null, AuthOrchestrationReadScope);
  const project = useProject(environmentId && projectId ? { environmentId, projectId } : null);
  const generation = useAtomValue(
    serverEnvironment.configValueAtom(environmentId ?? null),
    (config) =>
      input.entry && environmentId
        ? workspaceRuntimeRequestGeneration(config, { environmentId }, input.entry)
        : null,
  );
  const key: NavigationOwner = {
    entry: input.entry,
    environmentId,
    projectId,
    threadId,
    href,
    location,
    registry,
    connection,
    session,
    generation,
    canRead,
    originCreatedAt: project?.createdAt,
    originRoot: project?.workspaceRoot,
  };
  const [binding, setBinding] = useState(() => ({
    key,
    navigation: bindProjectNavigation(key, router, input.originIsCurrent, input.subscribeOrigin),
  }));
  if (!shallow(binding.key, key))
    setBinding({
      key,
      navigation: bindProjectNavigation(key, router, input.originIsCurrent, input.subscribeOrigin),
    });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revoke retained navigation when its mounted scope, session or release changes
  useLayoutEffect(() => binding.navigation?.mount(), [binding]);
  return binding.navigation?.controller;
}
