import { describe, expect, it, vi } from "vite-plus/test";

import { createActivityController } from "./activity.ts";
import { createComposerUiRegistry } from "./uiRegistry.ts";
import type { UiPluginRelease } from "./uiRelease.ts";
import {
  scopeWorkspacePanelProps,
  type WorkspaceLabels,
  type WorkspacePanelProps,
} from "./workspace.ts";

const release: UiPluginRelease = {
  format: 1,
  pluginId: "example/workspace",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [{ kind: "workspace.panel", localId: "pane", title: "Inspection", order: 0 }],
  artifacts: { web: { entry: "/plugins/workspace/mf-manifest.json", expose: "./ui" } },
};

const module = {
  uiPlugin: {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    target: "web",
    contributions: [{ kind: "workspace.panel", localId: "pane", Component: () => null }],
  },
};

const labels: WorkspaceLabels = {
  agents: "Agents",
  activity: "Activity",
  follow: "Follow",
  following: "Following",
  pause: "Pause",
  paused: "Paused",
  resume: "Resume",
  pin: "Pin",
  pinned: "Pinned",
  unpin: "Unpin",
  attach: "Attach",
  attached: "Attached",
  attachUnavailable: "Unavailable",
  open: "Open",
  loading: "Loading",
  unavailable: "Unavailable",
  disconnected: "Disconnected",
  waiting: "Waiting",
  noTarget: "No target",
  truncated: "More history",
  newActivity: "New activity",
};

describe("workspace contribution lifetimes", () => {
  it.each(["unregister", "unavailable", "dispose"] as const)(
    "revokes retained actions before %s cleanup and preserves a reentrant replacement",
    (operation) => {
      const registry = createComposerUiRegistry({
        format: 1,
        plugins: [{ enabled: true, release }],
      });
      const scope = { environmentId: "env-a", projectId: "project-a", threadId: "thread-a" };
      const owner = createActivityController({
        scope,
        status: "live",
        sequence: 1,
        actors: [],
        entries: [],
        truncated: false,
      });
      const attach = vi.fn(() => ({ status: "completed" as const }));
      const open = vi.fn(() => ({ status: "completed" as const }));
      const props: WorkspacePanelProps = {
        scope,
        activity: owner.controller,
        parts: { ResourceView: () => null, ActionButton: () => null },
        actions: { attachObservation: attach, openResource: open },
        labels,
      };
      const observation = {
        id: "capture-a",
        label: "File",
        resource: { ...scope, kind: "file" as const, path: "src/a.ts" },
      };
      const request = { ...scope, kind: "runtime-request" as const, requestId: "pending-request" };
      let retained: WorkspacePanelProps;
      const cleanupResults: ReturnType<WorkspacePanelProps["actions"]["openResource"]>[] = [];
      const cleanupStatuses: string[] = [];
      let replacementInstance: number | undefined;
      const unregister = registry.register(release, {
        uiPlugin: {
          ...module.uiPlugin,
          activate: (onCleanup: (cleanup: () => void) => void) => {
            onCleanup(() => {
              cleanupResults.push(
                retained.actions.attachObservation(observation),
                retained.actions.openResource(request),
              );
              cleanupStatuses.push(retained.activity.getSnapshot().status);
              if (operation !== "dispose") {
                registry.register(release, module);
                replacementInstance = registry.getSnapshot().workspacePanels[0]!.instanceId;
                cleanupResults.push(retained.actions.openResource(request));
              }
            });
          },
        },
      });
      const original = registry.getSnapshot().workspacePanels[0]!;
      retained = scopeWorkspacePanelProps(props, registry, original);
      if (operation === "unregister") unregister();
      else if (operation === "unavailable")
        registry.markUnavailable(release.pluginId, new Error("missing"));
      else registry.dispose();

      expect(cleanupStatuses).toEqual(["deleted"]);
      expect(cleanupResults).toEqual(
        Array.from({ length: operation === "dispose" ? 2 : 3 }, () => ({
          status: "refused",
          reason: "inactive",
        })),
      );
      expect(attach).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      if (operation !== "dispose") {
        expect(replacementInstance).not.toBe(original.instanceId);
        unregister();
        expect(registry.getSnapshot().workspacePanels[0]?.instanceId).toBe(replacementInstance);
        expect(registry.getSnapshot().diagnostics).toEqual([]);
        const replacement = scopeWorkspacePanelProps(
          props,
          registry,
          registry.getSnapshot().workspacePanels[0]!,
        );
        expect(replacement.actions.openResource(request)).toEqual({
          status: "completed",
        });
      }
      registry.dispose();
      owner.dispose();
    },
  );

  it("fences retained actions and activity across unload and same-release registration", async () => {
    const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
    const unregister = registry.register(release, module);
    const scope = { environmentId: "env-a", projectId: "project-a", threadId: "thread-a" };
    const owner = createActivityController({
      scope,
      status: "live",
      sequence: 1,
      actors: [
        {
          id: "actor-a",
          label: "Agent",
          environmentId: scope.environmentId,
          sourceThreadId: scope.threadId,
        },
      ],
      entries: [],
      truncated: false,
    });
    const attach = vi.fn(() => ({ status: "completed" as const }));
    const open = vi.fn(() => ({ status: "completed" as const }));
    const destinations = Object.freeze([
      { projectId: "project-b", label: "Same label", generation: "first" },
    ]);
    const travel = vi.fn(async () => ({ status: "completed" as const }));
    const stopProjects = vi.fn();
    const props: WorkspacePanelProps = {
      scope,
      activity: owner.controller,
      parts: { ResourceView: () => null, ActionButton: () => null },
      actions: { attachObservation: attach, openResource: open },
      projectNavigation: {
        getSnapshot: () => destinations,
        subscribe: () => stopProjects,
        openProject: travel,
      },
      labels,
    };
    const first = registry.getSnapshot().workspacePanels[0]!;
    const scoped = scopeWorkspacePanelProps(props, registry, first);
    const navigation = scoped.projectNavigation!;
    expect(navigation.getSnapshot()).toBe(destinations);
    expect(await navigation.openProject("project-b", "example/workspace/project")).toEqual({
      status: "completed",
    });
    const projectsChanged = vi.fn();
    const stopNavigation = navigation.subscribe(projectsChanged);
    const observation = {
      id: "capture-a",
      label: "File",
      resource: { ...scope, kind: "file" as const, path: "src/a.ts" },
    };
    expect(scoped.actions.attachObservation(observation)).toEqual({ status: "completed" });
    const notified = vi.fn();
    const unwatch = scoped.activity.subscribe(notified);
    unregister();
    expect(projectsChanged).toHaveBeenCalledTimes(1);
    expect(stopProjects).toHaveBeenCalledTimes(1);
    expect(navigation.getSnapshot()).toEqual([]);
    expect(navigation.getSnapshot()).toBe(navigation.getSnapshot());
    expect(notified).toHaveBeenCalledTimes(1);
    expect(scoped.activity.getSnapshot()).toMatchObject({
      status: "deleted",
      actors: [],
      entries: [],
    });
    expect(scoped.activity.getSnapshot()).toBe(scoped.activity.getSnapshot());
    registry.register(release, module);
    expect(registry.getSnapshot().workspacePanels[0]!.instanceId).not.toBe(first.instanceId);
    expect(notified).toHaveBeenCalledTimes(1);
    expect(scoped.actions.attachObservation(observation)).toEqual({
      status: "refused",
      reason: "inactive",
    });
    expect(scoped.actions.openResource(observation.resource)).toEqual({
      status: "refused",
      reason: "inactive",
    });
    expect(scoped.actions.canOpenResource?.(observation.resource)).toBe(false);
    expect(await navigation.openProject("project-b", "example/workspace/project")).toEqual({
      status: "refused",
      reason: "inactive",
    });
    expect(travel).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    const replacement = scopeWorkspacePanelProps(
      props,
      registry,
      registry.getSnapshot().workspacePanels[0]!,
    );
    expect(replacement.actions.openResource(observation.resource)).toEqual({ status: "completed" });
    unwatch();
    stopNavigation();
    expect(stopProjects).toHaveBeenCalledTimes(1);
    registry.dispose();
    owner.dispose();
    expect(replacement.actions.openResource(observation.resource)).toEqual({
      status: "refused",
      reason: "inactive",
    });
  });

  it("keeps one project navigation while the host rebuilds panel props", () => {
    const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
    const unregister = registry.register(release, module);
    const scope = { environmentId: "env-a", projectId: "project-a", threadId: "thread-a" };
    const owner = createActivityController({
      scope,
      status: "live",
      sequence: 1,
      actors: [],
      entries: [],
      truncated: false,
    });
    const destinations = Object.freeze([
      { projectId: "project-b", label: "Visited", generation: "first" },
    ]);
    const projectNavigation = {
      getSnapshot: () => destinations,
      subscribe: () => () => {},
      openProject: async () => ({ status: "completed" as const }),
    };
    // Every host render builds a fresh props object around the same controller.
    const render = (): WorkspacePanelProps => ({
      scope,
      activity: owner.controller,
      parts: { ResourceView: () => null, ActionButton: () => null },
      actions: {
        attachObservation: () => ({ status: "completed" }),
        openResource: () => ({ status: "completed" }),
      },
      projectNavigation,
      labels,
    });
    const entry = registry.getSnapshot().workspacePanels[0]!;
    const first = scopeWorkspacePanelProps(render(), registry, entry).projectNavigation;
    expect(scopeWorkspacePanelProps(render(), registry, entry).projectNavigation).toBe(first);
    unregister();
    registry.register(release, module);
    const replacement = scopeWorkspacePanelProps(
      render(),
      registry,
      registry.getSnapshot().workspacePanels[0]!,
    ).projectNavigation;
    expect(replacement).not.toBe(first);
    expect(first?.getSnapshot()).toEqual([]);
    expect(replacement?.getSnapshot()).toBe(destinations);
    registry.dispose();
    owner.dispose();
  });

  it("isolates a failed pane without removing other contribution kinds", () => {
    const selected: UiPluginRelease = {
      ...release,
      contributions: [
        ...release.contributions,
        { kind: "browser.toolbar", localId: "browser", order: 0 },
      ],
    };
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: true, release: selected }],
    });
    registry.register(selected, {
      uiPlugin: {
        ...module.uiPlugin,
        contributions: [
          ...module.uiPlugin.contributions,
          { kind: "browser.toolbar", localId: "browser", Component: () => null },
        ],
      },
    });
    registry.reportRenderFailure("example/workspace/pane", new Error("pane failed"));
    expect(registry.getSnapshot().workspacePanels).toEqual([]);
    expect(registry.getSnapshot().browserToolbar).toHaveLength(1);
    registry.dispose();
  });
});
