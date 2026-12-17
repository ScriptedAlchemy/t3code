import {
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import type { WorkspaceObservation, WorkspaceResource } from "@t3tools/plugin-api/ui";
import * as DateTime from "effect/DateTime";

import { describe, expect, it, vi } from "vite-plus/test";
import "~/index.css";

import { render } from "../../../test/render";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import {
  ReferenceResource,
  WorkspaceResourceFrame,
  WorkspaceFileContent,
  WorkspaceDiffContent,
  workspaceDiffTarget,
  WorkspaceBrowserContent,
  WorkspaceSourceSnapshot,
} from "./WorkspaceResourceView";
import { WorkspaceHostContext } from "./workspaceHostContext";
import { createWorkspaceObservationOwner } from "./workspaceObservations";

type FileChange = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;

describe("workspace source capture", () => {
  it.each(["url", "pull-request"] as const)(
    "captures the visible %s reference without filesystem access and revokes it with the view",
    async (kind) => {
      const scope = {
        environmentId: "environment-a",
        projectId: "project-a",
        threadId: "thread-a",
      };
      const url = "https://github.com/example/project/pull/42";
      const resource: WorkspaceResource =
        kind === "url"
          ? { kind, environmentId: scope.environmentId, threadId: scope.threadId, url }
          : {
              kind,
              environmentId: scope.environmentId,
              threadId: scope.threadId,
              url,
              repository: "example/project",
              number: 42,
              projectId: scope.projectId,
            };
      const captures = createWorkspaceObservationOwner(scope);
      const connection = {};
      const resourceAllowed = () => true;
      const current = { scope, connection, resourceAllowed, canAttach: true };
      const observations = vi.fn<(observation: WorkspaceObservation | null) => void>();
      await using screen = await render(
        <WorkspaceHostContext
          value={{
            scope,
            captures,
            connection,
            resourceAllowed,
            canCapture: true,
            canReadFiles: false,
            canReadScreens: true,
          }}
        >
          <ReferenceResource resource={resource} onObservationChange={observations} />
        </WorkspaceHostContext>,
      );
      await expect.element(screen.getByText(url, { exact: true })).toBeVisible();
      const observation = observations.mock.calls.at(-1)![0]!;
      expect(captures.resolve(observation, current)).toMatchObject({
        text: kind === "url" ? url : `example/project #42\n${url}`,
      });
      await screen.unmount();
      expect(captures.resolve(observation, current)).toEqual({
        status: "refused",
        reason: "stale-observation",
      });
    },
  );

  it.each(["server", "desktop"] as const)(
    "observes a headed %s tab through its supported host surface",
    async (runtime) => {
      const scope = {
        environmentId: "environment-a",
        projectId: "project-a",
        threadId: "thread-a",
      };
      let preview: PreviewSessionSnapshot = {
        threadId: scope.threadId,
        tabId: "native-tab",
        runtime,
        headless: false,
        navStatus: { _tag: "Success", url: "https://example.test/work", title: "Work" },
        canGoBack: false,
        canGoForward: false,
        updatedAt: "2026-11-01T00:00:00.000Z",
      };
      const resource: WorkspaceResource = {
        kind: "preview",
        environmentId: scope.environmentId,
        threadId: scope.threadId,
        tabId: preview.tabId,
      };
      const host = {
        scope,
        captures: createWorkspaceObservationOwner(scope),
        connection: {},
        canCapture: true,
        canReadFiles: true,
        canReadScreens: true,
        resourceAllowed: () => true,
      };
      const browserSource = vi.fn();
      const StreamView = ({ resource: tab }: { resource: WorkspaceResource }) => {
        browserSource(tab);
        return <canvas />;
      };
      const view = (live: boolean) => (
        <WorkspaceHostContext value={host}>
          <div className="flex h-100 flex-col">
            <WorkspaceBrowserContent
              resource={resource}
              live={live}
              session={preview}
              serverEpoch="server-a"
              listLoaded
              httpBaseUrl="http://example.test"
              StreamView={StreamView}
            />
          </div>
        </WorkspaceHostContext>
      );
      await using screen = await render(view(true));
      if (runtime === "server") {
        expect(browserSource).toHaveBeenCalledWith(
          expect.objectContaining({ threadId: scope.threadId, tabId: resource.tabId }),
        );
        const canvas = screen.container.querySelector("canvas");
        expect(canvas).toBeInstanceOf(HTMLCanvasElement);
        await screen.rerender(view(false));
        preview = {
          ...preview,
          navStatus: {
            _tag: "Success",
            url: "http://example.test/api/assets/token/guide.pdf",
            title: "Guide",
          },
        };
        await screen.rerender(view(false));
        expect(screen.container.querySelector("canvas")).toBe(canvas);
        await screen.rerender(view(true));
        expect(screen.container.querySelector("canvas")).toBeNull();
      } else {
        expect(browserSource).not.toHaveBeenCalled();
        expect(screen.container.querySelector("canvas")).toBeNull();
        await expect
          .element(screen.getByText("Open this browser to view or control its existing session."))
          .toBeVisible();
      }
    },
  );

  it("reports inspection in the empty lower part of a short file's resource area", async () => {
    const scope = { environmentId: "environment-a", projectId: "project-a", threadId: "thread-a" };
    const resource: WorkspaceResource = {
      kind: "file",
      environmentId: scope.environmentId,
      threadId: scope.threadId,
      path: "src/short.ts",
    };

    const interact = vi.fn();
    await getSyntaxHighlighterPromise("typescript");
    await using screen = await render(
      <WorkspaceHostContext
        value={{
          scope,
          captures: createWorkspaceObservationOwner(scope),
          connection: {},
          canCapture: true,
          canReadFiles: true,
          canReadScreens: true,
          resourceAllowed: () => true,
        }}
      >
        <div className="h-100 w-100" data-testid="resource-space">
          <WorkspaceResourceFrame resource={resource} live onUserInteraction={interact}>
            <WorkspaceFileContent
              resource={resource}
              live
              query={{
                data: { contents: "const short = 1;\n", truncated: false },
                isFile: true,
                isPending: false,
                error: null,
              }}
            />
          </WorkspaceResourceFrame>
        </div>
      </WorkspaceHostContext>,
    );
    const body = () =>
      screen.container.querySelector("diffs-container")?.shadowRoot?.textContent ?? "";
    await vi.waitFor(() => expect(body()).toContain("short"));
    const bounds = screen.container
      .querySelector<HTMLElement>('[data-testid="resource-space"]')!
      .getBoundingClientRect();
    const target = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.bottom - 24);
    expect(target).not.toBeNull();
    target!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, composed: true, deltaY: 80 }));
    await vi.waitFor(() => expect(interact).toHaveBeenCalledTimes(1));
    target!.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, composed: true, key: "PageDown" }),
    );
    await vi.waitFor(() => expect(interact).toHaveBeenCalledTimes(2));
  });

  it("reveals a source line without reporting a user interaction", async () => {
    const scope = { environmentId: "environment-a", projectId: "project-a", threadId: "thread-a" };
    const resource: WorkspaceResource = {
      kind: "file",
      environmentId: scope.environmentId,
      threadId: scope.threadId,
      path: "src/long.ts",
      line: 250,
    };
    const captures = createWorkspaceObservationOwner(scope);
    const interact = vi.fn();
    const text = Array.from(
      { length: 400 },
      (_, index) => `const line${index + 1} = ${index + 1};`,
    ).join("\n");
    await getSyntaxHighlighterPromise("typescript");
    await using screen = await render(
      <WorkspaceHostContext
        value={{
          scope,
          captures,
          connection: {},
          canCapture: true,
          canReadFiles: true,
          canReadScreens: true,
          resourceAllowed: () => true,
        }}
      >
        <div className="flex h-100 flex-col">
          <WorkspaceSourceSnapshot
            resource={resource}
            name="long.ts"
            label="Workspace file snapshot"
            snapshot={{ text, truncated: false }}
            onUserInteraction={interact}
          />
        </div>
      </WorkspaceHostContext>,
    );
    await vi.waitFor(() =>
      expect(
        screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector('[data-line="250"]'),
      ).toBeInstanceOf(HTMLElement),
    );
    expect(interact).not.toHaveBeenCalled();
  });

  it("freezes file bytes while paused, replaces the capture on resume and revokes it on read access loss", async () => {
    const scope = { environmentId: "environment-a", projectId: "project-a", threadId: "thread-a" };
    const resource: WorkspaceResource = {
      kind: "file",
      environmentId: scope.environmentId,
      threadId: scope.threadId,
      path: "src/example.ts",
    };
    const captures = createWorkspaceObservationOwner(scope);
    const connection = {};
    const resourceAllowed = () => true;
    const observations = vi.fn<(observation: WorkspaceObservation | null) => void>();
    const current = { scope, connection, resourceAllowed, canAttach: true };
    let contents = "const original = 1;\n";
    const view = (live: boolean, canReadFiles = true) => (
      <WorkspaceHostContext
        value={{
          scope,
          captures,
          connection,
          resourceAllowed,
          canCapture: true,
          canReadFiles,
          canReadScreens: true,
        }}
      >
        <div className="flex h-100 flex-col">
          <WorkspaceResourceFrame resource={resource} live={live}>
            <WorkspaceFileContent
              resource={resource}
              live={live}
              onObservationChange={observations}
              query={{
                data: { contents, truncated: false },
                isFile: true,
                isPending: false,
                error: null,
              }}
            />
          </WorkspaceResourceFrame>
        </div>
      </WorkspaceHostContext>
    );

    await getSyntaxHighlighterPromise("typescript");
    await using screen = await render(view(true));
    const originalCode = screen.getByText("const original = 1;", { exact: true });
    const changedCode = screen.getByText("const changed = 2;", { exact: true });
    await expect.element(originalCode).toBeVisible();
    const first = observations.mock.calls.at(-1)![0]!;
    expect(captures.resolve(first, current)).toMatchObject({ text: "const original = 1;\n" });

    contents = "const changed = 2;\n";
    await screen.rerender(view(false));
    await expect.element(originalCode).toBeVisible();
    await expect.element(changedCode).not.toBeInTheDocument();
    expect(captures.resolve(first, current)).toMatchObject({ text: "const original = 1;\n" });

    await screen.rerender(view(true));
    await expect.element(changedCode).toBeVisible();
    const latest = observations.mock.calls.at(-1)![0]!;
    expect(latest.id).not.toBe(first.id);
    expect(captures.resolve(first, current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    expect(captures.resolve(latest, current)).toMatchObject({ text: "const changed = 2;\n" });

    await screen.rerender(view(false, false));
    expect(screen.container.querySelector("diffs-container")).toBeNull();
    await expect.element(screen.getByText("File unavailable", { exact: true })).toBeVisible();
    expect(observations).toHaveBeenLastCalledWith(null);
    expect(captures.resolve(latest, current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
  });

  it("loads omitted recorded diffs and holds their displayed bytes and capture through a paused detail refresh", async () => {
    const scope = { environmentId: "environment-a", projectId: "project-a", threadId: "thread-a" };
    const patch = (value: string) =>
      `diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-const before = 0;\n+const ${value} = 1;\n`;
    const original: FileChange = {
      type: "file_change",
      id: TurnItemId.make("change-a"),
      threadId: ThreadId.make(scope.threadId),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
      fileName: "src/example.ts",
      diffStr: patch("original"),
      oldStr: "const before = 0;\n",
      newStr: "const original = 1;\n",
    };
    // Successful wire file-change rows omit all three bodies; getTurnItem owns their detail.
    const { diffStr: _patch, oldStr: _before, newStr: _after, ...wireItem } = original;
    let currentWireItem = wireItem;
    let detailPending = true;
    let detailItem: FileChange | null = null;
    const resource: WorkspaceResource = {
      kind: "diff",
      environmentId: scope.environmentId,
      threadId: scope.threadId,
      itemId: original.id,
    };
    const captures = createWorkspaceObservationOwner(scope);
    const connection = {};
    const resourceAllowed = () => true;
    const observations = vi.fn<(observation: WorkspaceObservation | null) => void>();
    const current = { scope, connection, resourceAllowed, canAttach: true };
    const view = (live: boolean) => (
      <WorkspaceHostContext
        value={{
          scope,
          captures,
          connection,
          resourceAllowed,
          canCapture: true,
          canReadFiles: true,
          canReadScreens: true,
        }}
      >
        <div className="flex h-100 flex-col">
          <WorkspaceDiffContent
            resource={resource}
            cwd="/workspace"
            item={detailItem}
            pending={detailPending}
            live={live}
            onObservationChange={observations}
          />
        </div>
      </WorkspaceHostContext>
    );
    await getSyntaxHighlighterPromise("diff");
    await using screen = await render(view(true));
    expect(observations.mock.calls.filter(([observation]) => observation !== null)).toEqual([]);
    expect(workspaceDiffTarget(resource, currentWireItem)).toEqual({
      environmentId: scope.environmentId,
      threadId: scope.threadId,
      itemId: original.id,
      revision: "2026-11-01T00:00:00.000Z",
    });

    detailItem = original;
    detailPending = false;
    await screen.rerender(view(true));
    const body = () =>
      screen.container.querySelector("diffs-container")?.shadowRoot?.textContent ?? "";
    await vi.waitFor(() => expect(body()).toContain("original"));
    const first = observations.mock.calls.at(-1)![0]!;
    expect(captures.resolve(first, current)).toMatchObject({ text: patch("original") });

    const updatedAt = DateTime.makeUnsafe("2026-11-01T00:00:01.000Z");
    currentWireItem = { ...wireItem, updatedAt };
    expect(workspaceDiffTarget(resource, currentWireItem).revision).toBe(
      "2026-11-01T00:00:01.000Z",
    );
    detailItem = null;
    detailPending = true;
    await screen.rerender(view(false));
    expect(body()).toContain("original");
    expect(captures.resolve(first, current)).toMatchObject({ text: patch("original") });

    detailItem = { ...original, updatedAt, diffStr: patch("replacement") };
    detailPending = false;
    await screen.rerender(view(false));
    expect(body()).toContain("original");
    expect(body()).not.toContain("replacement");
    expect(captures.resolve(first, current)).toMatchObject({ text: patch("original") });

    await screen.rerender(view(true));
    await vi.waitFor(() => expect(body()).toContain("replacement"));
    const latest = observations.mock.calls.at(-1)![0]!;
    expect(captures.resolve(latest, current)).toMatchObject({ text: patch("replacement") });
    expect(captures.resolve(first, current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    await screen.unmount();
    expect(captures.resolve(latest, current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
  });
});
