import { createInstance } from "@module-federation/runtime";
import {
  WorkspacePanelSurface,
  createActivityController,
  workspaceResourceKey,
  type ActivityEntry,
  type ActivityScope,
  type ActivitySnapshot,
  type UiPlugin,
  type WorkspaceActionButtonProps,
  type WorkspaceLabels,
  type WorkspacePanelProps,
  type WorkspaceResource,
  type WorkspaceResourceViewProps,
} from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { followRelease } from "@t3tools/plugin-follow/release";
import { useEffect, useState, useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import { Button } from "~/components/ui/button";
import { uiClientShares } from "~/federation/uiShares";
import "~/index.css";
import { act, render } from "./render";

const labels: WorkspaceLabels = {
  agents: "Agents",
  activity: "Recent activity",
  follow: "Follow",
  following: "Following",
  pause: "Pause",
  paused: "Paused",
  resume: "Resume following",
  pin: "Pin view",
  pinned: "Pinned",
  unpin: "Unpin view",
  attach: "Attach this view",
  attached: "Added to the draft",
  attachUnavailable: "This view is no longer available to attach",
  open: "Open",
  loading: "Loading activity",
  unavailable: "Activity unavailable",
  disconnected: "Showing last observed activity",
  waiting: "Waiting for agent activity",
  noTarget: "No preview for this activity",
  truncated: "Recent items",
  newActivity: "The agent has moved on",
};

interface FollowModule {
  readonly uiPlugin: UiPlugin;
  readonly runtimeIdentity: {
    readonly useState: typeof useState;
    readonly useSyncExternalStore: typeof useSyncExternalStore;
    readonly workspaceResourceKey: typeof workspaceResourceKey;
  };
}

async function loadFollow(index: number) {
  const release = followRelease();
  const name = `follow_fixture_${index}`;
  const runtime = createInstance({
    name: `follow_fixture_host_${index}`,
    remotes: [{ name, entry: new URL(release.artifacts.web.entry, window.location.href).href }],
    shared: uiClientShares,
    shareStrategy: "loaded-first",
  });
  const module = await runtime.loadRemote<FollowModule>(`${name}/ui`);
  expect(module?.runtimeIdentity.useState).toBe(useState);
  expect(module?.runtimeIdentity.useSyncExternalStore).toBe(useSyncExternalStore);
  expect(module?.runtimeIdentity.workspaceResourceKey).toBe(workspaceResourceKey);
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  const unregister = registry.register(release, module);
  return { registry, release, module, unregister };
}

function ActionButton(props: WorkspaceActionButtonProps) {
  return <Button variant="outline" size="sm" {...props} />;
}

function ResourceView({
  resource,
  live = false,
  onUserInteraction,
  onObservationChange,
}: WorkspaceResourceViewProps) {
  const key = workspaceResourceKey(resource);
  useEffect(() => {
    onObservationChange?.({ id: key, label: key, resource });
    return () => onObservationChange?.(null);
  }, [key, resource, onObservationChange]);
  return (
    <div
      className="h-full overflow-auto"
      data-testid="controlled-resource"
      data-live={live}
      onWheel={onUserInteraction}
      onPointerDown={onUserInteraction}
    >
      <pre data-testid="controlled-resource-key">
        {resource.kind === "file" ? resource.path : key}
      </pre>
      <pre>{Array.from({ length: 60 }, (_, index) => `Source line ${index + 1}`).join("\n")}</pre>
    </div>
  );
}

const scope: ActivityScope = {
  environmentId: "follow-environment",
  projectId: "project",
  threadId: "thread",
};

function work(id: string, actorId = "parent", targetScope = scope): ActivityEntry {
  return {
    id,
    itemId: id,
    actorId,
    runId: "run",
    kind: "file_search",
    title: `Read ${id}.ts`,
    status: "completed",
    updatedAt: "2026-12-02T00:00:00.000Z",
    targets: [
      {
        kind: "file",
        environmentId: targetScope.environmentId,
        threadId: targetScope.threadId,
        path: `src/${id}.ts`,
        sourceItemId: id,
      },
    ],
  };
}

function activity(entries: readonly ActivityEntry[], targetScope = scope): ActivitySnapshot {
  return {
    scope: targetScope,
    status: "live",
    sequence: entries.length,
    actors: [
      {
        id: "parent",
        label: "Main agent",
        environmentId: targetScope.environmentId,
        sourceThreadId: targetScope.threadId,
      },
      {
        id: "child",
        parentId: "parent",
        label: "Review agent",
        environmentId: targetScope.environmentId,
        sourceThreadId: targetScope.threadId,
      },
    ],
    entries,
    truncated: false,
  };
}

function panel(
  props: WorkspacePanelProps,
  registry: ReturnType<typeof createComposerUiRegistry>,
  contributionId = "t3/follow/pane",
) {
  return (
    <div className="flex h-128 w-96 flex-col">
      <WorkspacePanelSurface
        registry={registry}
        contributionId={contributionId}
        panelProps={props}
        fallback={<span data-testid="follow-unavailable">Unavailable</span>}
      />
    </div>
  );
}

it("loads an independent Follow remote and lets user exploration win over ongoing agent activity", async () => {
  const installed = await loadFollow(1);
  const first = work("first");
  const child = work("review", "child");
  const pending = {
    ...work("tool"),
    kind: "dynamic_tool",
    status: "running",
    targets: [{ kind: "activity", ...scope, itemId: "tool" }],
  } satisfies ActivityEntry;
  const owner = createActivityController(activity([first, child, pending]));
  const attach = vi.fn<WorkspacePanelProps["actions"]["attachObservation"]>(() => ({
    status: "completed",
  }));
  const open = vi.fn<WorkspacePanelProps["actions"]["openResource"]>(() => ({
    status: "completed",
  }));
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      installed.registry.dispose();
    },
  };
  const props: WorkspacePanelProps = {
    scope,
    activity: owner.controller,
    parts: { ResourceView, ActionButton },
    actions: { attachObservation: attach, openResource: open },
    labels,
  };
  // The public contribution boundary does not need a router or an application connection.
  await using screen = await render(panel(props, installed.registry), { router: false });
  const resource = screen.getByTestId("controlled-resource-key");
  await expect.element(resource).toHaveTextContent("src/first.ts");
  await expect
    .element(screen.getByTestId("controlled-resource"))
    .toHaveAttribute("data-live", "true");
  const root = screen.getByTestId("federated-follow-panel");
  expect(attach).not.toHaveBeenCalled();
  await page.screenshot({ path: "__screenshots__/follow-plugin-following.png" });

  const bounds = screen.getByTestId("controlled-resource").element().getBoundingClientRect();
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: bounds.left + bounds.width / 2,
    y: bounds.top + Math.min(bounds.height / 2, 80),
    deltaX: 0,
    deltaY: 80,
  });
  await expect.element(root).toHaveAttribute("data-follow-mode", "paused");
  await expect
    .element(screen.getByTestId("controlled-resource"))
    .toHaveAttribute("data-live", "false");
  await expect.element(screen.getByText(labels.newActivity)).not.toBeInTheDocument();
  const second = work("second");
  await act(() => owner.publish(activity([first, child, pending, second])));
  await expect.element(resource).toHaveTextContent("src/first.ts");
  await expect.element(screen.getByTestId("follow-new-activity")).toBeVisible();
  await screen.getByTestId("follow-pin").click();
  await expect.element(root).toHaveAttribute("data-follow-mode", "pinned");
  await expect.element(screen.getByText(labels.newActivity)).toBeVisible();
  await page.screenshot({ path: "__screenshots__/follow-plugin-pinned.png" });
  const third = work("third");
  await act(() =>
    owner.publish({ ...activity([first, child, pending, second, third]), status: "cached" }),
  );
  await expect.element(resource).toHaveTextContent("src/first.ts");
  await expect.element(screen.getByTestId("follow-status")).toHaveTextContent(labels.disconnected);
  await screen.getByRole("button", { name: labels.unpin }).click();
  await expect.element(resource).toHaveTextContent("src/first.ts");
  await expect.element(screen.getByRole("button", { name: labels.pin })).toBeVisible();
  await screen.getByTestId("follow-toggle").click();
  await expect.element(resource).toHaveTextContent("src/third.ts");
  await expect.element(screen.getByText(labels.newActivity)).not.toBeInTheDocument();
  await expect.element(root).toHaveAttribute("data-follow-mode", "following");
  await expect
    .element(screen.getByTestId("controlled-resource"))
    .toHaveAttribute("data-live", "true");

  await screen.getByRole("button", { name: "Review agent", exact: true }).click();
  await expect.element(resource).toHaveTextContent("src/review.ts");
  await act(() => owner.publish(activity([first, child, pending, second, third, work("fourth")])));
  await expect.element(resource).toHaveTextContent("src/review.ts");
  expect(attach).not.toHaveBeenCalled();
  await screen.getByTestId("follow-attach").click();
  expect(attach).toHaveBeenCalledExactlyOnceWith({
    id: workspaceResourceKey(child.targets[0]!),
    label: workspaceResourceKey(child.targets[0]!),
    resource: child.targets[0],
  });
  await expect
    .element(screen.getByTestId("follow-attachment-status"))
    .toHaveTextContent(labels.attached);
  attach.mockReturnValueOnce({ status: "refused", reason: "stale-observation" });
  await screen.getByTestId("follow-attach").click();
  await expect
    .element(screen.getByTestId("follow-attachment-status"))
    .toHaveTextContent(labels.attachUnavailable);
  expect(attach).toHaveBeenCalledTimes(2);
  await screen.getByTestId("follow-open").click();
  expect(open).toHaveBeenCalledExactlyOnceWith(child.targets[0]);

  await act(() => installed.unregister());
  await expect.element(screen.getByTestId("follow-unavailable")).toBeVisible();
  await expect.element(root).not.toBeInTheDocument();
  expect(installed.registry.getSnapshot().workspacePanels).toHaveLength(0);
  await act(() => installed.registry.register(installed.release, installed.module));
  await expect.element(root).toHaveAttribute("data-follow-mode", "following");
  await expect.element(resource).toHaveTextContent("src/fourth.ts");
  expect(attach).toHaveBeenCalledTimes(2);
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
});

it("does not carry a pinned view or observation into another environment or a deleted scope", async () => {
  const installed = await loadFollow(2);
  const owner = createActivityController(activity([work("first")]));
  const otherScope = { ...scope, environmentId: "other-environment" };
  const otherWork = work("other", "parent", otherScope);
  const other = createActivityController(activity([otherWork], otherScope));
  const attached: WorkspaceResource[] = [];
  const actions: WorkspacePanelProps["actions"] = {
    canOpenResource: () => false,
    attachObservation: (observation) => {
      attached.push(observation.resource);
      return { status: "completed" };
    },
    openResource: () => ({ status: "completed" }),
  };
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      other.dispose();
      installed.registry.dispose();
    },
  };
  const props: WorkspacePanelProps = {
    scope,
    activity: owner.controller,
    parts: { ResourceView, ActionButton },
    actions,
    labels,
  };
  // This drives the public contribution boundary, not application routing.
  await using screen = await render(panel(props, installed.registry), { router: false });
  await expect
    .element(screen.getByTestId("controlled-resource-key"))
    .toHaveTextContent("src/first.ts");
  await expect.element(screen.getByTestId("follow-open")).toBeDisabled();
  await screen.getByTestId("follow-pin").click();
  await expect
    .element(screen.getByTestId("federated-follow-panel"))
    .toHaveAttribute("data-follow-mode", "pinned");
  await screen.rerender(
    panel({ ...props, scope: otherScope, activity: other.controller }, installed.registry),
  );
  await expect
    .element(screen.getByTestId("controlled-resource-key"))
    .toHaveTextContent("src/other.ts");
  await expect
    .element(screen.getByTestId("federated-follow-panel"))
    .toHaveAttribute("data-follow-mode", "following");
  await act(() => owner.publish(activity([work("late-old-environment")])));
  await expect
    .element(screen.getByTestId("controlled-resource-key"))
    .toHaveTextContent("src/other.ts");
  await screen.getByTestId("follow-attach").click();
  expect(attached).toEqual([otherWork.targets[0]]);
  await act(() => other.publish({ ...activity([otherWork], otherScope), status: "deleted" }));
  await expect.element(screen.getByTestId("follow-empty")).toHaveTextContent(labels.unavailable);
  await expect.element(screen.getByTestId("controlled-resource-key")).not.toBeInTheDocument();
  expect(attached).toHaveLength(1);
});

it("isolates two workspace contributions that share one remote component and registration", async () => {
  const loaded = await loadFollow(3);
  loaded.registry.dispose();
  const contribution = loaded.module?.uiPlugin.contributions.find(
    (candidate) => candidate.kind === "workspace.panel",
  );
  if (!loaded.module || !contribution)
    throw new Error("The Follow artifact has no workspace panel.");
  const release: UiPluginRelease = {
    ...loaded.release,
    contributions: [
      ...loaded.release.contributions,
      { localId: "alternate", kind: "workspace.panel" as const, order: 21, title: "Alternate" },
    ],
  };
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  registry.register(release, {
    uiPlugin: {
      ...loaded.module.uiPlugin,
      contributions: [
        ...loaded.module.uiPlugin.contributions,
        { ...contribution, localId: "alternate" },
      ],
    },
  });
  const owner = createActivityController(activity([work("first")]));
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      registry.dispose();
    },
  };
  const props: WorkspacePanelProps = {
    scope,
    activity: owner.controller,
    parts: { ResourceView, ActionButton },
    actions: {
      attachObservation: () => ({ status: "completed" }),
      openResource: () => ({ status: "completed" }),
    },
    labels,
  };
  // Both contributions use the same emitted component; only the public host contribution identity differs.
  await using screen = await render(panel(props, registry), { router: false });
  await expect
    .element(screen.getByTestId("controlled-resource-key"))
    .toHaveTextContent("src/first.ts");
  await screen.getByTestId("follow-pin").click();
  await expect
    .element(screen.getByTestId("federated-follow-panel"))
    .toHaveAttribute("data-follow-mode", "pinned");
  await act(() => owner.publish(activity([work("first"), work("second")])));
  await screen.rerender(panel(props, registry, "t3/follow/alternate"));
  await expect
    .element(screen.getByTestId("federated-follow-panel"))
    .toHaveAttribute("data-follow-mode", "following");
  await expect
    .element(screen.getByTestId("controlled-resource-key"))
    .toHaveTextContent("src/second.ts");
});

it.each([
  {
    kind: "preview",
    environmentId: scope.environmentId,
    threadId: scope.threadId,
    tabId: "observed-tab",
  } satisfies WorkspaceResource,
  {
    kind: "device",
    environmentId: scope.environmentId,
    threadId: scope.threadId,
    hostId: "device-host",
    deviceId: "observed-device",
    platform: "ios",
    name: "Observed phone",
  } satisfies WorkspaceResource,
])(
  "preserves the mounted $kind view across opaque tools and repeated resource activity",
  async (target) => {
    const installed = await loadFollow(target.kind === "preview" ? 4 : 5);
    const first: ActivityEntry = {
      ...work("open"),
      kind: "dynamic_tool",
      title: "Open observed surface",
      targets: [target],
    };
    const pending: ActivityEntry = {
      ...work("navigate"),
      kind: "dynamic_tool",
      title: "Navigate observed surface",
      status: "running",
      targets: [
        {
          kind: "activity",
          environmentId: scope.environmentId,
          threadId: scope.threadId,
          itemId: "navigate",
        },
      ],
    };
    const resolved: ActivityEntry = {
      ...pending,
      status: "completed",
      targets: [{ ...target }],
    };
    const owner = createActivityController(activity([first]));
    const attach = vi.fn<WorkspacePanelProps["actions"]["attachObservation"]>(() => ({
      status: "completed",
    }));
    using _resources = {
      [Symbol.dispose]: () => {
        owner.dispose();
        installed.registry.dispose();
      },
    };
    const props: WorkspacePanelProps = {
      scope,
      activity: owner.controller,
      parts: { ResourceView, ActionButton },
      actions: { attachObservation: attach, openResource: () => ({ status: "completed" }) },
      labels,
    };
    await using screen = await render(panel(props, installed.registry), { router: false });
    const view = screen.getByTestId("controlled-resource");
    const mountedView = view.element();
    await expect.element(view).toHaveAttribute("data-live", "true");
    await act(() => owner.publish(activity([first, pending])));
    await expect
      .element(screen.getByRole("button", { name: pending.title, exact: true }))
      .toHaveAttribute("aria-pressed", "false");
    expect(view.element()).toBe(mountedView);
    await expect
      .element(screen.getByTestId("controlled-resource-key"))
      .toHaveTextContent(workspaceResourceKey(target));

    await act(() => owner.publish(activity([first, resolved])));
    await expect
      .element(screen.getByRole("button", { name: resolved.title, exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    expect(view.element()).toBe(mountedView);
    await screen.getByTestId("follow-pin").click();
    await expect.element(view).toHaveAttribute("data-live", "false");
    const next: ActivityEntry = {
      ...resolved,
      id: "inspect",
      itemId: "inspect",
      title: "Inspect observed surface",
      targets: [{ ...target }],
    };
    await act(() => owner.publish(activity([first, resolved, next])));
    await expect.element(screen.getByTestId("follow-new-activity")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: resolved.title, exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    expect(view.element()).toBe(mountedView);
    await screen.getByTestId("follow-toggle").click();
    await expect.element(view).toHaveAttribute("data-live", "true");
    await expect
      .element(screen.getByRole("button", { name: next.title, exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    expect(view.element()).toBe(mountedView);
    expect(attach).not.toHaveBeenCalled();
    await screen.getByTestId("follow-attach").click();
    expect(attach).toHaveBeenCalledExactlyOnceWith({
      id: workspaceResourceKey(target),
      label: workspaceResourceKey(target),
      resource: next.targets[0],
    });

    // Recorded source resources still have distinct source-item identities.
    const file = work("source-after-observing");
    await act(() => owner.publish(activity([first, resolved, next, file])));
    await expect
      .element(screen.getByTestId("controlled-resource-key"))
      .toHaveTextContent("src/source-after-observing.ts");
    const mountedFile = view.element();
    expect(mountedFile).not.toBe(mountedView);
    const revisedFile: ActivityEntry = {
      ...file,
      id: "read-source-again",
      itemId: "read-source-again",
      title: "Read the same file again",
      targets: [
        {
          kind: "file",
          environmentId: scope.environmentId,
          threadId: scope.threadId,
          path: "src/source-after-observing.ts",
          sourceItemId: "read-source-again",
        },
      ],
    };
    await act(() => owner.publish(activity([first, resolved, next, file, revisedFile])));
    await expect
      .element(screen.getByRole("button", { name: revisedFile.title, exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    expect(view.element()).not.toBe(mountedFile);
  },
);

function ShortResourceView({ resource }: WorkspaceResourceViewProps) {
  return (
    <div data-testid="short-resource" tabIndex={0}>
      {resource.kind === "file" ? resource.path : workspaceResourceKey(resource)}
    </div>
  );
}

it("pauses over blank resource space, keyboard inspection and explicit Open", async () => {
  const installed = await loadFollow(6);
  const first = work("short-file");
  const second = work("later-file");
  const third = work("last-file");
  const owner = createActivityController(activity([first]));
  const open = vi.fn<WorkspacePanelProps["actions"]["openResource"]>(() => ({
    status: "completed",
  }));
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      installed.registry.dispose();
    },
  };
  const props: WorkspacePanelProps = {
    scope,
    activity: owner.controller,
    parts: { ResourceView: ShortResourceView, ActionButton },
    actions: { attachObservation: () => ({ status: "completed" }), openResource: open },
    labels,
  };
  // The emitted contribution must own inspection even when a renderer has only a short body.
  await using screen = await render(panel(props, installed.registry), { router: false });
  const root = screen.getByTestId("federated-follow-panel");
  const view = screen.getByTestId("short-resource");
  await expect.element(view).toHaveTextContent("src/short-file.ts");
  const bounds = screen.getByTestId("follow-resource").element().getBoundingClientRect();
  const contentBounds = view.element().getBoundingClientRect();
  expect(bounds.bottom).toBeGreaterThan(contentBounds.bottom + 20);
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: bounds.left + bounds.width / 2,
    y: bounds.bottom - 10,
    deltaX: 0,
    deltaY: 80,
  });
  await expect.element(root).toHaveAttribute("data-follow-mode", "paused");
  await act(() => owner.publish(activity([first, second])));
  await expect.element(view).toHaveTextContent("src/short-file.ts");

  await screen.getByTestId("follow-toggle").click();
  await expect.element(view).toHaveTextContent("src/later-file.ts");
  view.element().focus();
  await cdp().send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "PageDown",
    code: "PageDown",
    windowsVirtualKeyCode: 34,
    nativeVirtualKeyCode: 34,
  });
  await cdp().send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "PageDown",
    code: "PageDown",
    windowsVirtualKeyCode: 34,
    nativeVirtualKeyCode: 34,
  });
  await expect.element(root).toHaveAttribute("data-follow-mode", "paused");
  await screen.getByTestId("follow-toggle").click();
  await screen.getByTestId("follow-open").click();
  expect(open).toHaveBeenCalledExactlyOnceWith(second.targets[0]);
  await expect.element(root).toHaveAttribute("data-follow-mode", "paused");
  await act(() => owner.publish(activity([first, second, third])));
  await expect.element(view).toHaveTextContent("src/later-file.ts");
});
