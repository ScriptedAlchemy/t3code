import { createMemoryHistory } from "@tanstack/react-router";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2GetTurnItemInput,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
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
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import { StrictMode, useEffect, useState, useSyncExternalStore } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { Button } from "~/components/ui/button";
import { useComposerDraftStore } from "~/composerDraftStore";
import { loadHostRemote } from "~/federation/host";
import { installUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { fileContextReference } from "~/lib/composerContextRecords";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
} from "./fakeEnvironment";
import { followRelease } from "./uiReleases.ts";
import { act, render } from "./render";
import { createTestFederationHost } from "./federationHost";
import { within } from "@testing-library/dom";
import { commands } from "@rstest/browser";
import { accessibleName } from "./browserActions";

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

async function loadFollow() {
  const release = followRelease;
  createTestFederationHost();
  const module = await loadHostRemote<FollowModule>(release.artifacts.web);
  expect(module.runtimeIdentity.useState).toBe(useState);
  expect(module.runtimeIdentity.useSyncExternalStore).toBe(useSyncExternalStore);
  expect(module.runtimeIdentity.workspaceResourceKey).toBe(workspaceResourceKey);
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
  const installed = await loadFollow();
  const first = work("first");
  const child = work("review", "child");
  const pending = {
    ...work("tool"),
    kind: "dynamic_tool",
    status: "running",
    targets: [{ kind: "activity", ...scope, itemId: "tool" }],
  } satisfies ActivityEntry;
  const owner = createActivityController(activity([first, child, pending]));
  const attach = rs.fn<WorkspacePanelProps["actions"]["attachObservation"]>(() => ({
    status: "completed",
  }));
  const open = rs.fn<WorkspacePanelProps["actions"]["openResource"]>(() => ({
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
  await expect.element(resource).toContainText("src/first.ts");
  await expect
    .element(screen.getByTestId("controlled-resource"))
    .toHaveAttribute("data-live", "true");
  const root = screen.getByTestId("federated-follow-panel");
  expect(attach).not.toHaveBeenCalled();

  const bounds = within(screen.container)
    .getByTestId("controlled-resource")
    .getBoundingClientRect();
  await commands.sendCdp("Input.dispatchMouseEvent", {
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
  await expect.element(screen.getByText(labels.newActivity)).not.toBeAttached();
  const second = work("second");
  await act(() => owner.publish(activity([first, child, pending, second])));
  await expect.element(resource).toContainText("src/first.ts");
  await expect.element(screen.getByTestId("follow-new-activity")).toBeVisible();
  await screen.getByTestId("follow-pin").click();
  await expect.element(root).toHaveAttribute("data-follow-mode", "pinned");
  await expect.element(screen.getByText(labels.newActivity)).toBeVisible();
  const third = work("third");
  await act(() =>
    owner.publish({ ...activity([first, child, pending, second, third]), status: "cached" }),
  );
  await expect.element(resource).toContainText("src/first.ts");
  await expect.element(screen.getByTestId("follow-status")).toContainText(labels.disconnected);
  await screen.getByRole("button", { name: labels.unpin }).click();
  await expect.element(resource).toContainText("src/first.ts");
  await expect.element(screen.getByRole("button", { name: labels.pin })).toBeVisible();
  await screen.getByTestId("follow-toggle").click();
  await expect.element(resource).toContainText("src/third.ts");
  await expect.element(screen.getByText(labels.newActivity)).not.toBeAttached();
  await expect.element(root).toHaveAttribute("data-follow-mode", "following");
  await expect
    .element(screen.getByTestId("controlled-resource"))
    .toHaveAttribute("data-live", "true");

  await screen.getByRole("button", { name: "Review agent", exact: true }).click();
  await expect.element(resource).toContainText("src/review.ts");
  await act(() => owner.publish(activity([first, child, pending, second, third, work("fourth")])));
  await expect.element(resource).toContainText("src/review.ts");
  expect(attach).not.toHaveBeenCalled();
  await screen.getByTestId("follow-attach").click();
  expect(attach).toHaveBeenCalledExactlyOnceWith({
    id: workspaceResourceKey(child.targets[0]!),
    label: workspaceResourceKey(child.targets[0]!),
    resource: child.targets[0],
  });
  await expect
    .element(screen.getByTestId("follow-attachment-status"))
    .toContainText(labels.attached);
  attach.mockReturnValueOnce({ status: "refused", reason: "stale-observation" });
  await screen.getByTestId("follow-attach").click();
  await expect
    .element(screen.getByTestId("follow-attachment-status"))
    .toContainText(labels.attachUnavailable);
  expect(attach).toHaveBeenCalledTimes(2);
  await screen.getByTestId("follow-open").click();
  expect(open).toHaveBeenCalledExactlyOnceWith(child.targets[0]);

  await act(() => installed.unregister());
  await expect.element(screen.getByTestId("follow-unavailable")).toBeVisible();
  await expect.element(root).not.toBeAttached();
  expect(installed.registry.getSnapshot().workspacePanels).toHaveLength(0);
  await act(() => installed.registry.register(installed.release, installed.module));
  await expect.element(root).toHaveAttribute("data-follow-mode", "following");
  await expect.element(resource).toContainText("src/fourth.ts");
  expect(attach).toHaveBeenCalledTimes(2);
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
});

it("does not carry a pinned view or observation into another environment or a deleted scope", async () => {
  const installed = await loadFollow();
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
  await expect.element(screen.getByTestId("controlled-resource-key")).toContainText("src/first.ts");
  await expect.element(screen.getByTestId("follow-open")).toBeDisabled();
  await screen.getByTestId("follow-pin").click();
  await expect
    .element(screen.getByTestId("federated-follow-panel"))
    .toHaveAttribute("data-follow-mode", "pinned");
  await screen.rerender(
    panel({ ...props, scope: otherScope, activity: other.controller }, installed.registry),
  );
  await expect.element(screen.getByTestId("controlled-resource-key")).toContainText("src/other.ts");
  await expect
    .element(screen.getByTestId("federated-follow-panel"))
    .toHaveAttribute("data-follow-mode", "following");
  await act(() => owner.publish(activity([work("late-old-environment")])));
  await expect.element(screen.getByTestId("controlled-resource-key")).toContainText("src/other.ts");
  await screen.getByTestId("follow-attach").click();
  expect(attached).toEqual([otherWork.targets[0]]);
  await act(() => other.publish({ ...activity([otherWork], otherScope), status: "deleted" }));
  await expect.element(screen.getByTestId("follow-empty")).toContainText(labels.unavailable);
  await expect.element(screen.getByTestId("controlled-resource-key")).not.toBeAttached();
  expect(attached).toHaveLength(1);
});

it("isolates two workspace contributions that share one remote component and registration", async () => {
  const loaded = await loadFollow();
  loaded.registry.dispose();
  const contribution = loaded.module.uiPlugin.contributions.find(
    (candidate) => candidate.kind === "workspace.panel",
  );
  if (!contribution) throw new Error("The Follow artifact has no workspace panel.");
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
  await expect.element(screen.getByTestId("controlled-resource-key")).toContainText("src/first.ts");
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
    .toContainText("src/second.ts");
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
    const installed = await loadFollow();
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
    const attach = rs.fn<WorkspacePanelProps["actions"]["attachObservation"]>(() => ({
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
    const mountedView = within(screen.container).getByTestId("controlled-resource");
    await expect.element(view).toHaveAttribute("data-live", "true");
    await act(() => owner.publish(activity([first, pending])));
    await expect
      .element(screen.getByRole("button", { name: pending.title, exact: true }))
      .toHaveAttribute("aria-pressed", "false");
    expect(within(screen.container).getByTestId("controlled-resource")).toBe(mountedView);
    await expect
      .element(screen.getByTestId("controlled-resource-key"))
      .toContainText(workspaceResourceKey(target));

    await act(() => owner.publish(activity([first, resolved])));
    await expect
      .element(screen.getByRole("button", { name: resolved.title, exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    expect(within(screen.container).getByTestId("controlled-resource")).toBe(mountedView);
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
    expect(within(screen.container).getByTestId("controlled-resource")).toBe(mountedView);
    await screen.getByTestId("follow-toggle").click();
    await expect.element(view).toHaveAttribute("data-live", "true");
    await expect
      .element(screen.getByRole("button", { name: next.title, exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    expect(within(screen.container).getByTestId("controlled-resource")).toBe(mountedView);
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
      .toContainText("src/source-after-observing.ts");
    const mountedFile = within(screen.container).getByTestId("controlled-resource");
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
    expect(within(screen.container).getByTestId("controlled-resource")).not.toBe(mountedFile);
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
  const installed = await loadFollow();
  const first = work("short-file");
  const second = work("later-file");
  const third = work("last-file");
  const owner = createActivityController(activity([first]));
  const open = rs.fn<WorkspacePanelProps["actions"]["openResource"]>(() => ({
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
  await expect.element(view).toContainText("src/short-file.ts");
  const bounds = within(screen.container).getByTestId("follow-resource").getBoundingClientRect();
  const contentBounds = within(screen.container)
    .getByTestId("short-resource")
    .getBoundingClientRect();
  expect(bounds.bottom).toBeGreaterThan(contentBounds.bottom + 20);
  await commands.sendCdp("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: bounds.left + bounds.width / 2,
    y: bounds.bottom - 10,
    deltaX: 0,
    deltaY: 80,
  });
  await expect.element(root).toHaveAttribute("data-follow-mode", "paused");
  await act(() => owner.publish(activity([first, second])));
  await expect.element(view).toContainText("src/short-file.ts");

  await screen.getByTestId("follow-toggle").click();
  await expect.element(view).toContainText("src/later-file.ts");
  within(screen.container).getByTestId("short-resource").focus();
  await commands.sendCdp("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "PageDown",
    code: "PageDown",
    windowsVirtualKeyCode: 34,
    nativeVirtualKeyCode: 34,
  });
  await commands.sendCdp("Input.dispatchKeyEvent", {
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
  await expect.element(view).toContainText("src/later-file.ts");
});

it("opens the emitted Follow panel, reveals a source citation, and retains the draft on reopen", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1100, 780);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const { registry, unregister } = await loadFollow();
  using _unregister = { [Symbol.dispose]: unregister };
  using _composition = { [Symbol.dispose]: installUiComposition(registry) };
  const owner = threadWithHistory("follow-route", 1);
  const path = "/workspace/render/src/long.ts";
  const contents = Array.from(
    { length: 400 },
    (_, index) => `const line${index + 1} = ${index + 1};`,
  ).join("\n");
  const workItem = {
    threadId: owner.id,
    runId: owner.runs[0]!.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    status: "completed",
    startedAt: owner.runs[0]!.requestedAt,
    completedAt: owner.runs[0]!.requestedAt,
    updatedAt: owner.runs[0]!.requestedAt,
  } as const;
  const change = {
    ...workItem,
    id: TurnItemId.make("follow-diff"),
    type: "file_change",
    title: "Recorded edit",
    ordinal: 2,
    fileName: path,
  } satisfies OrchestrationV2TurnItem;
  const command = {
    ...workItem,
    id: TurnItemId.make("follow-command"),
    type: "command_execution",
    title: "Run verification",
    ordinal: 3,
    input: "echo summary",
    outputOmitted: true,
  } satisfies OrchestrationV2TurnItem;
  const search = {
    ...workItem,
    id: TurnItemId.make("follow-search"),
    type: "file_search",
    title: "Find line 250",
    ordinal: 4,
    results: [{ fileName: path, line: 250 }],
  } satisfies OrchestrationV2TurnItem;
  const ref = { environmentId: ENVIRONMENT_ID, threadId: owner.id };
  using _environment = installFakeEnvironment([
    { ...owner, items: [...owner.items, change, command, search] },
  ]);
  const readDetail = rs.fn(({ threadId, itemId }: OrchestrationV2GetTurnItemInput) =>
    Effect.succeed({
      item:
        threadId !== owner.id
          ? null
          : itemId === change.id
            ? {
                ...change,
                diffStr: "@@ -1 +1 @@\n-before edit\n+after recorded edit",
              }
            : itemId === command.id
              ? { ...command, outputOmitted: false, output: "verification output" }
              : null,
    }),
  );
  using _detail = answerRpc(ORCHESTRATION_V2_WS_METHODS.getTurnItem, readDetail);
  using _file = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({ relativePath: path, contents, byteLength: contents.length, truncated: false }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${owner.id}`] }),
  );
  await router.load();
  const container = document.createElement("div");
  container.id = "root";
  container.style.height = "100dvh";
  await using screen = await render(
    <StrictMode>
      <AppRoot router={router} />
    </StrictMode>,
    { container, router: false },
  );
  await expect.element(screen.getByText("Answer 0 for follow-route.")).toBeVisible();
  await act(() => useComposerDraftStore.getState().setPrompt(ref, "Explain this line."));
  const commandsBefore = dispatchedCommands().length;
  const menu = screen.getByRole("button", { name: "Add panel surface", exact: true });
  const openFollow = async () => {
    if (
      within(screen.container).queryByRole("button", {
        name: accessibleName("Add panel surface", true),
      }) === null
    ) {
      await screen.getByRole("button", { name: "Toggle right panel", exact: true }).click();
    }
    await menu.click();
    await page.getByRole("menuitem", { name: "Follow", exact: true }).click();
  };
  await openFollow();
  const follow = screen.getByTestId("federated-follow-panel");
  const resource = follow.getByTestId("follow-resource");
  const readLine = (text: string) => {
    const panel = within(screen.container).getByTestId("federated-follow-panel");
    const scroller = within(panel)
      .getByTestId("follow-resource")
      .querySelector<HTMLElement>(".file-preview-virtualizer")!;
    const line = Array.from(scroller.querySelectorAll("diffs-container"))
      .flatMap((host) =>
        Array.from(host.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? []),
      )
      .find((element) => element.textContent?.trim() === text);
    if (!line) throw new Error(`No rendered line for ${text}`);
    return { line, scroller };
  };
  const expectCitationInView = async () => {
    const citation = "const line250 = 250;";
    await expect.element(resource.getByText(citation, { exact: true })).toBeVisible();
    await rs.waitFor(() => {
      const { line, scroller } = readLine(citation);
      const viewport = scroller.getBoundingClientRect();
      const row = line.getBoundingClientRect();
      expect(scroller.scrollTop).toBeGreaterThan(0);
      expect(row.top).toBeGreaterThanOrEqual(viewport.top);
      expect(row.bottom).toBeLessThanOrEqual(viewport.bottom);
    });
  };
  await expectCitationInView();
  await expect.element(follow).toHaveAttribute("data-follow-mode", "following");

  await follow.getByTestId("follow-pin").click();
  await expect.element(follow).toHaveAttribute("data-follow-mode", "pinned");
  const attach = follow.getByTestId("follow-attach");
  const draft = () => useComposerDraftStore.getState().getComposerDraft(ref)!;
  await attach.click();
  await attach.click();
  expect(draft().files).toHaveLength(1);
  expect(draft().prompt).toContain("Explain this line.");
  expect(dispatchedCommands().slice(commandsBefore)).toEqual([]);

  for (const number of [250, 251]) {
    const identifier = `line${number}`;
    const { line } = readLine(`const ${identifier} = ${number};`);
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let selected = walker.nextNode();
    while (selected && !selected.textContent?.includes(identifier)) selected = walker.nextNode();
    if (!selected) throw new Error(`Missing identifier ${identifier}`);
    const offset = selected.textContent!.indexOf(identifier);
    await act(() => {
      document
        .getSelection()!
        .setBaseAndExtent(selected, offset, selected, offset + identifier.length);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await attach.click();
    await expect
      .element(follow.getByTestId("follow-attachment-status"))
      .toContainText("Attached to draft");
  }
  const prompt = draft().prompt;
  expect(draft().files).toHaveLength(3);

  await follow.getByRole("button", { name: "Recorded edit", exact: true }).click();
  await expect.element(resource.getByText("after recorded edit", { exact: false })).toBeVisible();
  expect(readDetail).toHaveBeenCalledWith(
    expect.objectContaining({ threadId: owner.id, itemId: change.id }),
    ENVIRONMENT_ID,
  );
  await follow.getByRole("button", { name: "Run verification", exact: true }).click();
  await expect.element(resource.getByText("verification output", { exact: true })).toBeVisible();
  expect(readDetail).toHaveBeenCalledWith(
    expect.objectContaining({ threadId: owner.id, itemId: command.id }),
    ENVIRONMENT_ID,
  );

  await screen.getByRole("button", { name: "Close Follow", exact: true }).click();
  await expect.element(follow).not.toBeAttached();
  await openFollow();
  await expect.element(follow).toHaveAttribute("data-follow-mode", "following");
  await expectCitationInView();
  const retained = draft();
  expect(retained.prompt).toBe(prompt);
  expect(retained.prompt).not.toMatch(/line25[01]/);
  expect(collectComposerContextReferences(retained.prompt)).toMatchObject(
    retained.files.map(fileContextReference),
  );
  expect(await Promise.all(retained.files.map(({ file }) => file?.text()))).toEqual(
    [contents, "line250", "line251"].map(
      (text) => `Workspace file snapshot: ${path}\n${ENVIRONMENT_ID} / ${owner.id}\n\n${text}`,
    ),
  );
  expect(dispatchedCommands().slice(commandsBefore)).toEqual([]);
});
