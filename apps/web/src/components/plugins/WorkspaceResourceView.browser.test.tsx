import type { WorkspaceObservation, WorkspaceResource } from "@t3tools/plugin-api/ui";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";

import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { act, render } from "../../../test/render";
import {
  WorkspaceFrameView,
  WorkspaceResourceFrame,
  WorkspaceSourceSnapshot,
  type WorkspaceFrameSource,
} from "./WorkspaceResourceView";
import { WorkspaceHostContext, type WorkspaceHost } from "./workspaceHostContext";
import { createWorkspaceObservationOwner } from "./workspaceObservations";

function createHost() {
  const scope = {
    environmentId: "test-environment",
    projectId: "test-project",
    threadId: "test-thread",
  };
  return {
    scope,
    connection: {},
    canCapture: true,
    canReadFiles: true,
    canReadScreens: true,
    captures: createWorkspaceObservationOwner(scope),
    resourceAllowed: () => true,
  } satisfies WorkspaceHost;
}

function createFrameFixture() {
  const host = createHost();
  const resource = {
    kind: "preview",
    environmentId: host.scope.environmentId,
    threadId: host.scope.threadId,
    tabId: "test-tab",
  } satisfies WorkspaceResource;
  const stop = vi.fn();
  const source = vi.fn<WorkspaceFrameSource>((canvas, { onFrame }) => {
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#24a050";
    context.fillRect(0, 0, 1, 1);
    onFrame();
    return stop;
  });
  const observations = vi.fn<(observation: WorkspaceObservation | null) => void>();
  const view = ({
    live,
    hidden = false,
    replacement,
  }: {
    live: boolean;
    hidden?: boolean;
    replacement?: WorkspaceFrameSource;
  }) => (
    <WorkspaceHostContext value={host}>
      <div className="h-60 w-80 flex-col" style={{ display: hidden ? "none" : "flex" }}>
        <WorkspaceFrameView
          resource={resource}
          live={live}
          label="Browser frame"
          source={replacement ?? source}
          sourceKey={replacement ? "replacement" : "test-tab"}
          onObservationChange={observations}
        />
      </div>
    </WorkspaceHostContext>
  );
  return { host, source, stop, observations, view };
}

function readPixel(canvas: HTMLCanvasElement) {
  return Array.from(canvas.getContext("2d")!.getImageData(0, 0, 1, 1).data);
}

it("retains paused source bytes, updates without stealing focus, and withdraws out-of-scope captures", async () => {
  const initialHost = createHost();
  const { scope, connection, captures, resourceAllowed } = initialHost;
  const resource = {
    kind: "file",
    environmentId: scope.environmentId,
    threadId: scope.threadId,
    path: "example.ts",
  } satisfies WorkspaceResource;
  const current = { scope, connection, resourceAllowed, canAttach: true };
  const observations = vi.fn<(observation: WorkspaceObservation | null) => void>();
  const original = "const original = 1;\n";
  const changed = "const changed = 2;\n";
  const view = (text: string, live = false, host: WorkspaceHost = initialHost) => (
    <WorkspaceHostContext value={host}>
      <textarea aria-label="Composer" />
      <div className="flex h-100 flex-col">
        <WorkspaceResourceFrame resource={resource} live={live}>
          <WorkspaceSourceSnapshot
            resource={resource}
            live={live}
            name={resource.path}
            label="Workspace file snapshot"
            snapshot={{ text, truncated: false }}
            onObservationChange={observations}
          />
        </WorkspaceResourceFrame>
      </div>
    </WorkspaceHostContext>
  );

  await getSyntaxHighlighterPromise("typescript");
  await using screen = await render(view(original));
  const originalLine = screen.getByText(original.trim(), { exact: true });
  const changedLine = screen.getByText(changed.trim(), { exact: true });
  await expect.element(originalLine).toBeVisible();
  const first = observations.mock.lastCall![0]!;
  expect(captures.resolve(first, current)).toMatchObject({ text: original });

  await screen.rerender(view(changed));
  await expect.element(originalLine).toBeVisible();
  await expect.element(changedLine).not.toBeInTheDocument();
  expect(captures.resolve(first, current)).toMatchObject({ text: original });

  const composer = screen.getByRole("textbox", { name: "Composer" });
  await composer.click();
  await expect.element(composer).toHaveFocus();
  await screen.rerender(view(changed, true));
  await expect.element(changedLine).toBeVisible();
  expect(document.activeElement).toBe(composer.element());
  const latest = observations.mock.lastCall![0]!;
  expect(captures.resolve(latest, current)).toMatchObject({ text: changed });
  expect(captures.resolve(first, current)).toEqual({
    status: "refused",
    reason: "stale-observation",
  });

  await screen.rerender(view(changed, true, { ...initialHost, resourceAllowed: () => false }));
  await expect
    .element(screen.getByText("This resource is outside the active workspace."))
    .toBeVisible();
  await expect.element(changedLine).not.toBeInTheDocument();
  expect(observations).toHaveBeenLastCalledWith(null);
  expect(captures.resolve(latest, current)).toEqual({
    status: "refused",
    reason: "stale-observation",
  });

  await screen.rerender(view(changed, true, { ...initialHost, connection: null }));
  await expect.element(screen.getByText("This workspace is disconnected.")).toBeVisible();
  await expect.element(changedLine).not.toBeInTheDocument();
});

it("stops and resumes live frame work when the document or panel is hidden", async () => {
  const { source, stop, observations, view } = createFrameFixture();
  await using screen = await render(view({ live: true }));
  await vi.waitFor(() => expect(source).toHaveBeenCalledTimes(1));
  const image = screen.getByRole("img", { name: "Browser frame" });
  const canvas = image.element().querySelector("canvas")!;
  expect(readPixel(canvas)).toEqual([36, 160, 80, 255]);

  const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
  using restoreVisibility = new DisposableStack();
  restoreVisibility.defer(() => {
    if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility);
    else Reflect.deleteProperty(document, "visibilityState");
  });
  const setVisibility = (visibility: DocumentVisibilityState) =>
    act(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });

  await setVisibility("hidden");
  await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
  expect(readPixel(canvas)).toEqual([36, 160, 80, 255]);
  await setVisibility("visible");
  await vi.waitFor(() => expect(source).toHaveBeenCalledTimes(2));

  await screen.rerender(view({ live: true, hidden: true }));
  await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
  expect(readPixel(canvas)).toEqual([36, 160, 80, 255]);
  await screen.rerender(view({ live: true }));
  await vi.waitFor(() => expect(source).toHaveBeenCalledTimes(3));
  expect(image.element().querySelector("canvas")).toBe(canvas);
  expect(observations).toHaveBeenCalled();
  expect(observations.mock.calls.every(([observation]) => observation === null)).toBe(true);
});

it("holds and captures the first paused frame without restarting on a new source revision", async () => {
  const { host, source, stop, observations, view } = createFrameFixture();
  const { scope, connection, captures, resourceAllowed } = host;
  const current = { scope, connection, resourceAllowed, canAttach: true };
  await using screen = await render(view({ live: false }));
  const image = screen.getByRole("img", { name: "Browser frame" });
  await expect.element(image).toBeVisible();
  await vi.waitFor(() => {
    expect(stop).toHaveBeenCalledTimes(1);
    expect(observations.mock.lastCall?.[0]).toBeTruthy();
  });
  const observation = observations.mock.lastCall![0]!;
  const captured = captures.resolve(observation, current);
  expect(captured).toMatchObject({ image: { blob: expect.any(Blob) } });

  const replacement = vi.fn<WorkspaceFrameSource>(() => () => {});
  await screen.rerender(view({ live: false, replacement }));
  expect(source).toHaveBeenCalledTimes(1);
  expect(replacement).not.toHaveBeenCalled();
  expect(readPixel(image.element().querySelector("canvas")!)).toEqual([36, 160, 80, 255]);
  expect(captures.resolve(observation, current)).toBe(captured);
});
