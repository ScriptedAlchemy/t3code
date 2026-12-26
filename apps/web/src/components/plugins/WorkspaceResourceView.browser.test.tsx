import { PreviewTabId, type PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { WorkspaceObservation, WorkspaceResource } from "@t3tools/plugin-api/ui";
import { StrictMode } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import "~/index.css";

import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { act, render } from "../../../test/render";
import {
  WorkspaceBrowserContent,
  WorkspaceFrameView,
  WorkspaceResourceFrame,
  WorkspaceSourceSnapshot,
  type WorkspaceFrameSource,
} from "./WorkspaceResourceView";
import { WorkspaceHostContext, type WorkspaceHost } from "./workspaceHostContext";
import { createWorkspaceObservationOwner } from "./workspaceObservations";
import { accessibleName } from "../../../test/browserActions";
import { within } from "@testing-library/dom";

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
  const stop = rs.fn();
  const source = rs.fn<WorkspaceFrameSource>((canvas, { onFrame }) => {
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#24a050";
    context.fillRect(0, 0, 1, 1);
    onFrame();
    return stop;
  });
  const observations = rs.fn<(observation: WorkspaceObservation | null) => void>();
  const view = ({
    live,
    hidden = false,
    replacement,
    label = "Browser frame",
  }: {
    live: boolean;
    hidden?: boolean;
    replacement?: WorkspaceFrameSource;
    label?: string;
  }) => (
    <WorkspaceHostContext value={host}>
      <div className="h-60 w-80 flex-col" style={{ display: hidden ? "none" : "flex" }}>
        <WorkspaceFrameView
          resource={resource}
          live={live}
          label={label}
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
  const observations = rs.fn<(observation: WorkspaceObservation | null) => void>();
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
  await expect.element(changedLine).not.toBeAttached();
  expect(captures.resolve(first, current)).toMatchObject({ text: original });

  await screen.rerender(view(original, true));
  expect(captures.resolve(first, current)).toEqual({
    status: "refused",
    reason: "stale-observation",
  });

  const composer = screen.getByRole("textbox", { name: "Composer" });
  await composer.click();
  await expect.element(composer).toBeFocused();
  await screen.rerender(view(changed, true));
  await expect.element(changedLine).toBeVisible();
  expect(document.activeElement).toBe(
    within(screen.container).getByRole("textbox", { name: accessibleName("Composer", false) }),
  );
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
  await expect.element(changedLine).not.toBeAttached();
  expect(observations).toHaveBeenLastCalledWith(null);
  expect(captures.resolve(latest, current)).toEqual({
    status: "refused",
    reason: "stale-observation",
  });

  await screen.rerender(view(changed, true, { ...initialHost, connection: null }));
  await expect.element(screen.getByText("This workspace is disconnected.")).toBeVisible();
  await expect.element(changedLine).not.toBeAttached();
});

it("stops and resumes live frame work when the document or panel is hidden", async () => {
  const { source, stop, observations, view } = createFrameFixture();
  await using screen = await render(view({ live: true }));
  await rs.waitFor(() => expect(source).toHaveBeenCalledTimes(1));
  const canvas = within(screen.container)
    .getByRole("img", { name: accessibleName("Browser frame", false) })
    .querySelector("canvas")!;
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
  await rs.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
  expect(readPixel(canvas)).toEqual([36, 160, 80, 255]);
  await setVisibility("visible");
  await rs.waitFor(() => expect(source).toHaveBeenCalledTimes(2));

  await screen.rerender(view({ live: true, hidden: true }));
  await rs.waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
  expect(readPixel(canvas)).toEqual([36, 160, 80, 255]);
  await screen.rerender(view({ live: true }));
  await rs.waitFor(() => expect(source).toHaveBeenCalledTimes(3));
  expect(
    within(screen.container)
      .getByRole("img", { name: accessibleName("Browser frame", false) })
      .querySelector("canvas"),
  ).toBe(canvas);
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
  await expect.element(screen.getByText("Paused frame")).toBeVisible();
  expect(stop).toHaveBeenCalledTimes(1);
  const observation = observations.mock.lastCall![0]!;
  const captured = captures.resolve(observation, current);
  expect(captured).toMatchObject({ image: { blob: expect.any(Blob) } });

  const replacement = rs.fn<WorkspaceFrameSource>(() => () => {});
  await screen.rerender(view({ live: false, replacement }));
  expect(source).toHaveBeenCalledTimes(1);
  expect(replacement).not.toHaveBeenCalled();
  expect(
    readPixel(
      within(screen.container)
        .getByRole("img", { name: accessibleName("Browser frame", false) })
        .querySelector("canvas")!,
    ),
  ).toEqual([36, 160, 80, 255]);
  expect(captures.resolve(observation, current)).toBe(captured);
});

it("revokes a paused browser capture when its tab closes and captures the replacement session", async () => {
  const { host, source, observations } = createFrameFixture();
  const { scope, connection, captures, resourceAllowed } = host;
  const current = { scope, connection, resourceAllowed, canAttach: true };
  const tabId = PreviewTabId.make("test-tab");
  const resource = { kind: "preview", ...scope, tabId } as const;
  const session: PreviewSessionSnapshot = {
    threadId: scope.threadId,
    tabId,
    navStatus: { _tag: "Idle" },
    canGoBack: false,
    canGoForward: false,
    runtime: "server",
    updatedAt: "2026-12-20T00:00:00.000Z",
  };
  function StreamView(
    props: Parameters<Parameters<typeof WorkspaceBrowserContent>[0]["StreamView"]>[0],
  ) {
    return <WorkspaceFrameView {...props} source={source} sourceKey="fixture" />;
  }
  const view = (session: PreviewSessionSnapshot | undefined) => (
    <WorkspaceHostContext value={host}>
      <div className="flex h-60 w-80 flex-col">
        <WorkspaceBrowserContent
          resource={resource}
          live={false}
          session={session}
          serverEpoch="test-server"
          listLoaded
          httpBaseUrl={null}
          StreamView={StreamView}
          onObservationChange={observations}
        />
      </div>
    </WorkspaceHostContext>
  );

  await using screen = await render(view(session));
  await expect.element(screen.getByText("Paused frame")).toBeVisible();
  const original = observations.mock.lastCall![0]!;
  const capture = captures.resolve(original, current);
  expect(capture).toMatchObject({ image: { blob: expect.any(Blob) } });

  await screen.rerender(view(undefined));
  await expect
    .element(screen.getByText("This browser session is no longer available."))
    .toBeVisible();
  expect(observations).toHaveBeenLastCalledWith(null);
  expect(captures.resolve(original, current)).toEqual({
    status: "refused",
    reason: "stale-observation",
  });

  await screen.rerender(view({ ...session, updatedAt: "2026-12-20T01:00:00.000Z" }));
  await expect.element(screen.getByText("Paused frame")).toBeVisible();
  expect(source).toHaveBeenCalledTimes(2);
  expect(observations.mock.lastCall?.[0]?.id).not.toBe(original.id);
});

it("retains the URL label and timestamp of the pixels painted before pause", async () => {
  const { host, source, observations, view } = createFrameFixture();
  const { scope, connection, captures, resourceAllowed } = host;
  const current = { scope, connection, resourceAllowed, canAttach: true };
  const paintedAt = "2026-12-20T12:00:00.000Z";
  const first = "Browser frame: https://example.test/a";
  const next = "Browser frame: https://example.test/b";
  rs.setSystemTime(new Date(paintedAt));
  using _time = { [Symbol.dispose]: () => rs.useRealTimers() };
  await using screen = await render(view({ live: true, label: first }));
  await expect.element(screen.getByText("Live screen")).toBeVisible();

  rs.setSystemTime(new Date("2026-12-20T12:01:00.000Z"));
  await screen.rerender(view({ live: true, label: next }));
  await screen.rerender(view({ live: false, label: next }));
  await expect.element(screen.getByText("Paused frame")).toBeVisible();
  expect(
    readPixel(
      within(screen.container)
        .getByRole("img", { name: accessibleName(first, false) })
        .querySelector("canvas")!,
    ),
  ).toEqual([36, 160, 80, 255]);
  const observation = observations.mock.lastCall![0]!;
  expect(observation.label).toBe(first);
  expect(captures.resolve(observation, current)).toMatchObject({
    image: { capturedAt: paintedAt, blob: { type: "image/png" } },
  });
  expect(source).toHaveBeenCalledTimes(1);

  await screen.rerender(view({ live: true, label: next }));
  expect(captures.resolve(observation, current)).toEqual({
    status: "refused",
    reason: "stale-observation",
  });
});

it("reveals the citation on a fresh viewer and keeps a manual scroll across source updates", async () => {
  const host = createHost();
  const resource = { kind: "file", ...host.scope, path: "long.txt", line: 250 } as const;
  const contents = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n");
  const view = (text: string) => (
    <StrictMode>
      <WorkspaceHostContext value={host}>
        <div className="flex h-100 flex-col">
          <WorkspaceSourceSnapshot
            resource={resource}
            name={resource.path}
            label="File snapshot"
            live
            snapshot={{ text, truncated: false }}
          />
        </div>
      </WorkspaceHostContext>
    </StrictMode>
  );
  await getSyntaxHighlighterPromise("text");
  await using screen = await render(view(contents));
  const scroller = () => screen.container.querySelector(".file-preview-virtualizer")!;
  await rs.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  scroller().scrollTop = 0;
  await expect.element(screen.getByText("line 1", { exact: true })).toBeVisible();
  await screen.rerender(view(`updated\n${contents}`));
  await expect.element(screen.getByText("updated", { exact: true })).toBeVisible();
  expect(scroller().scrollTop).toBe(0);
});

it("captures the exact selection and expands to whole lines only when Quote is invoked", async () => {
  const host = createHost();
  const { scope, connection, captures, resourceAllowed } = host;
  const current = { scope, connection, resourceAllowed, canAttach: true };
  const resource = { kind: "file", ...scope, path: "selection.txt" } as const;
  const text = "first line\nsecond line\n";
  const observations = rs.fn<(observation: WorkspaceObservation | null) => void>();
  await getSyntaxHighlighterPromise("text");
  await using screen = await render(
    <WorkspaceHostContext value={host}>
      <div className="flex h-60 w-80 flex-col">
        <WorkspaceSourceSnapshot
          resource={resource}
          name={resource.path}
          label="File snapshot"
          snapshot={{ text, truncated: false }}
          onObservationChange={observations}
        />
      </div>
    </WorkspaceHostContext>,
  );
  await expect.element(screen.getByText("second line")).toBeVisible();
  const row = screen.container
    .querySelector("diffs-container")
    ?.shadowRoot?.querySelector('[data-line="2"]');
  const node = row?.querySelector("span")?.firstChild;
  if (!node) throw new Error("Missing second source line");
  const scroller = screen.container.querySelector(".file-preview-virtualizer")!;
  await act(() => {
    scroller.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    document.getSelection()!.setBaseAndExtent(node, 0, node, 6);
    document.dispatchEvent(new Event("selectionchange"));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
  });
  const exact = observations.mock.lastCall![0]!;
  expect(captures.resolve(exact, current)).toMatchObject({ text: "second" });
  await page.getByRole("button", { name: "Quote selection in composer" }).click();
  const quote = observations.mock.lastCall![0]!;
  expect(captures.resolve(quote, current)).toMatchObject({ text: "second line" });
  expect(captures.resolve(exact, current)).toEqual({
    status: "refused",
    reason: "stale-observation",
  });
});
