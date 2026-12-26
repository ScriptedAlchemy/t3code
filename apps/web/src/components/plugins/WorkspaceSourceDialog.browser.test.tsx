import { makeThreadStructureSelector } from "@t3tools/client-runtime/state/threads";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { RegistryContext } from "@effect/atom-react";
import type { ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { act, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { makeThreadProjectionFixture } from "~/test-fixtures";
import { PortalContainerContext } from "../ui/portal-container";
import {
  WorkspaceSourceDialog,
  captureSourceOrigin,
  revealWorkspaceSource,
} from "./WorkspaceSourceDialog";
import { asLocator, accessibleName, pressKeys } from "../../../test/browserActions";
import { within } from "@testing-library/dom";

const parent = {
  environmentId: EnvironmentId.make("workspace-source-dialog-test"),
  threadId: ThreadId.make("parent"),
};
const child = { ...parent, threadId: ThreadId.make("side-chat") };
const projectId = ProjectId.make("source-project");
const cwd = "/workspace";
const text = Array.from({ length: 200 }, (_, index) => `Line ${index + 1}\n`).join("");

function setup() {
  const { environmentId } = parent;
  const transport = environmentSession.transportSessionAtom(environmentId);
  const session = environmentSession.sessionStateAtom(environmentId);
  const config = serverEnvironment.configValueAtom(environmentId);
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(transport, AsyncResult.success(Option.none()), { skipInitialRun: true }),
      Atom.initialValue(
        session,
        AsyncResult.success({
          authenticated: true,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "test-session",
          },
          permissions: [AuthFilesystemReadScope, AuthOrchestrationReadScope],
        }),
        { skipInitialRun: true },
      ),
      Atom.initialValue(config, null),
    ],
  });
  registry.mount(transport);
  registry.mount(session);
  registry.mount(config);

  // Navigation reads the invoking thread synchronously from the app registry on return.
  const status = environmentThreadDetails.statusAtom(parent);
  const detail = environmentThreadDetails.quietThreadAtom(parent);
  const projection = makeThreadProjectionFixture();
  appAtomRegistry.ensureNode(status).setInitialValue("live");
  appAtomRegistry.ensureNode(detail).setInitialValue(
    makeThreadStructureSelector()({
      environmentId,
      projection: {
        ...projection,
        thread: { ...projection.thread, id: parent.threadId, projectId },
      },
    }),
  );
  const unmountStatus = appAtomRegistry.mount(status);
  const unmountDetail = appAtomRegistry.mount(detail);
  const previous = useRightPanelStore.getState();
  previous.open(parent, "files");
  return {
    ui: (children: ReactNode) => <RegistryContext value={registry}>{children}</RegistryContext>,
    revalidateSource: () =>
      registry
        .ensureNode(transport)
        .setInitialValue(AsyncResult.success(Option.none(), { waiting: true })),
    [Symbol.dispose]() {
      unmountDetail();
      unmountStatus();
      registry.dispose();
      useRightPanelStore.setState(previous);
    },
  };
}

function activeSurface() {
  return selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, parent)?.id;
}

function source(overrides: Partial<Parameters<typeof revealWorkspaceSource>[0]> = {}) {
  return {
    target: child,
    parentId: parent.threadId,
    projectId,
    cwd,
    path: "src/first.txt",
    text,
    line: 82,
    view: window,
    isCurrent: () => true,
    ...overrides,
  };
}

function openChild() {
  useRightPanelStore.getState().openThread(parent, child.threadId);
}

function requestSource(input = source(), reveal = openChild) {
  return act(() => ({ result: revealWorkspaceSource(input, reveal) }));
}

function workspace({ invoker = true } = {}) {
  return (
    <>
      <style>{appCss}</style>
      {invoker && <button type="button">Inspect source</button>}
      <button type="button">Other control</button>
      <WorkspaceSourceDialog
        threadRef={child}
        projectId={projectId}
        cwd={cwd}
        parentId={parent.threadId}
      />
    </>
  );
}

const anyDialog = () => page.getByRole("dialog");
const firstDialog = () => page.getByRole("dialog", { name: /Read-only.*src\/first\.txt:82/ });

async function expectReturned(invoker: Element | null) {
  await expect.element(anyDialog()).not.toBeAttached();
  expect(activeSurface()).toBe("files");
  expect(document.activeElement).toBe(invoker ?? document.body);
}

it("returns to the invoking panel tab and button after Escape, Close, or source invalidation", async () => {
  using fixture = setup();
  await getSyntaxHighlighterPromise("text");
  await using screen = await render(fixture.ui(workspace()));
  const invoker = screen.getByRole("button", { name: "Inspect source" });
  await asLocator(invoker).click();
  // Resolved now: a closing modal still hides the page from role queries for a moment.
  const invokerElement = within(screen.container).getByRole("button", {
    name: accessibleName("Inspect source", false),
  });

  const first = await requestSource();
  await expect.element(firstDialog()).toBeVisible();
  await expect(first.result).resolves.toEqual({ status: "completed" });
  expect(activeSurface()).toBe(`thread:${child.threadId}`);
  await pressKeys("{Escape}");
  await expectReturned(invokerElement);

  const second = await requestSource();
  await expect(second.result).resolves.toEqual({ status: "completed" });
  expect(activeSurface()).toBe(`thread:${child.threadId}`);
  await firstDialog().getByRole("button", { name: "Close" }).click();
  await expectReturned(invokerElement);

  let current = true;
  const third = await requestSource(source({ isCurrent: () => current }));
  await expect(third.result).resolves.toEqual({ status: "completed" });
  expect(activeSurface()).toBe(`thread:${child.threadId}`);
  await act(() => {
    current = false;
    fixture.revalidateSource();
  });
  await expectReturned(invokerElement);
});

it("restores the panel but not focus when the invoking button has unmounted", async () => {
  using fixture = setup();
  await getSyntaxHighlighterPromise("text");
  await using screen = await render(fixture.ui(workspace()));
  await screen.getByRole("button", { name: "Inspect source" }).click();

  const { result } = await requestSource();
  await expect(result).resolves.toEqual({ status: "completed" });
  await screen.rerender(fixture.ui(workspace({ invoker: false })));
  await firstDialog().getByRole("button", { name: "Close" }).click();
  await expectReturned(null);
});

it("does not restore the origin over an intervening panel selection", async () => {
  using fixture = setup();
  await getSyntaxHighlighterPromise("text");
  await using screen = await render(fixture.ui(workspace()));
  await screen.getByRole("button", { name: "Inspect source" }).click();

  const { result } = await requestSource();
  await expect(result).resolves.toEqual({ status: "completed" });
  await act(() => useRightPanelStore.getState().open(parent, "diff"));
  await firstDialog().getByRole("button", { name: "Close" }).click();
  await expect.element(anyDialog()).not.toBeAttached();
  expect(activeSurface()).toBe("diff");
  expect(document.activeElement).toBe(document.body);
});

function popoutWorkspace(view: Window) {
  return (
    <>
      <textarea aria-label="Main composer" />
      <WorkspaceSourceDialog
        threadRef={parent}
        projectId={projectId}
        cwd={cwd}
        parentId={undefined}
      />
      {createPortal(
        <OwnerWindowContext value={view}>
          <PortalContainerContext value={view.document.body}>
            <style>{appCss}</style>
            <button type="button">Inspect in pop-out</button>
            <WorkspaceSourceDialog
              threadRef={parent}
              projectId={projectId}
              cwd={cwd}
              parentId={undefined}
            />
          </PortalContainerContext>
        </OwnerWindowContext>,
        view.document.body,
      )}
    </>
  );
}

it("keeps an own-thread source and its focus return in the pop-out window", async () => {
  using fixture = setup();
  await getSyntaxHighlighterPromise("text");
  const view = window.open("about:blank", "", "popup,width=800,height=640");
  if (!view) throw new Error("Expected a pop-out window");
  using _popout = { [Symbol.dispose]: () => view.close() };
  await using screen = await render(fixture.ui(popoutWorkspace(view)));
  const composer = within(screen.container).getByRole("textbox", {
    name: accessibleName("Main composer", false),
  }) as HTMLElement;
  const doc = view.document;
  const invoker = doc.querySelector("button")!;
  // Playwright emulates focus for each page. Control the window-activation signal separately
  // while asserting real DOM focus in both documents.
  using ownerFocus = rs.spyOn(doc, "hasFocus").mockReturnValue(true);
  composer.focus();
  view.focus();
  invoker.focus();
  expect(doc.activeElement).toBe(invoker);
  expect(document.activeElement).toBe(composer);

  const reveal = () => {};
  const input = source({ view, target: parent, parentId: undefined });
  const { result } = await requestSource(input, reveal);
  await expect(result).resolves.toEqual({ status: "completed" });
  const dialog = doc.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toMatch(/Read-only.*src\/first\.txt:82/s);
  expect(within(document.body).queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(composer);
  const close = dialog!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
  close.focus();
  expect(doc.activeElement).toBe(close);
  expect(document.activeElement).toBe(composer);
  await act(() => close.click());
  expect(doc.querySelector('[role="dialog"]')).toBeNull();
  expect(doc.activeElement).toBe(invoker);
  expect(document.activeElement).toBe(composer);
  expect(activeSurface()).toBe("files");

  ownerFocus.mockReturnValue(false);
  composer.focus();
  await requestSource(input, reveal);
  const backgroundClose = doc.querySelector<HTMLButtonElement>(
    '[role="dialog"] button[aria-label="Close"]',
  )!;
  expect(doc.activeElement).toBe(invoker);
  expect(document.activeElement).toBe(composer);
  await act(() => backgroundClose.click());
  expect(doc.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(composer);
});

it("replaces a pending source instead of stacking and returns to the first origin", async () => {
  using fixture = setup();
  await getSyntaxHighlighterPromise("text");
  await using screen = await render(fixture.ui(workspace()));
  const invoker = screen.getByRole("button", { name: "Inspect source" });
  await asLocator(invoker).click();

  const { first, second } = await act(() => {
    // Commit A's dialog, then replace it before the viewer can settle its line reveal.
    const first = flushSync(() => revealWorkspaceSource(source(), openChild));
    const firstClose = within(
      within(document.body).getByRole("dialog", { name: /Read-only.*src\/first\.txt:82/ }),
    ).getByRole("button", { name: accessibleName("Close", false) }) as HTMLElement;
    firstClose.focus();
    expect(document.activeElement).toBe(firstClose);
    expect(activeSurface()).toBe(`thread:${child.threadId}`);
    const second = revealWorkspaceSource(source({ path: "src/second.txt", line: 94 }), openChild);
    return { first, second };
  });
  await expect(first).resolves.toEqual({ status: "refused", reason: "inactive" });
  await expect(second).resolves.toEqual({ status: "completed" });
  await expect.element(firstDialog()).not.toBeAttached();
  await expect.element(anyDialog()).toHaveAccessibleName(/Read-only.*src\/second\.txt:94/);
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  await anyDialog().getByRole("button", { name: "Close" }).click();
  await expectReturned(
    within(screen.container).getByRole("button", { name: accessibleName("Inspect source", false) }),
  );
});

// The host's side-chat check only passes once the reveal has shown the side chat, so a stale
// source is found after the reveal and is undone before its result settles.
it("refuses a stale source without showing it and leaves the panel and focus at the origin", async () => {
  using fixture = setup();
  await using screen = await render(fixture.ui(workspace()));
  const invoker = screen.getByRole("button", { name: "Inspect source" });
  await asLocator(invoker).click();

  const { result } = await requestSource(source({ isCurrent: () => false }));
  await expect(result).resolves.toEqual({ status: "refused", reason: "unavailable" });
  expect(within(document.body).queryByRole("dialog")).toBeNull();
  expect(activeSurface()).toBe("files");
  await expect.element(invoker).toBeFocused();
});

it("returns to the origin recorded at the request, not where focus moved during the read", async () => {
  using fixture = setup();
  await getSyntaxHighlighterPromise("text");
  await using screen = await render(fixture.ui(workspace()));
  const invoker = screen.getByRole("button", { name: "Inspect source" });
  await asLocator(invoker).click();
  // Recorded synchronously when the request is made, before the owner and file reads.
  const origin = captureSourceOrigin({ view: window, projectId, panel: parent });

  // While the read is in flight the user moves to another control and panel tab.
  await screen.getByRole("button", { name: "Other control" }).click();
  await act(() => useRightPanelStore.getState().open(parent, "diff"));
  await act(() => useRightPanelStore.getState().open(parent, "files"));

  const { result } = await requestSource(source({ origin }));
  await expect(result).resolves.toEqual({ status: "completed" });
  await firstDialog().getByRole("button", { name: "Close" }).click();
  await expectReturned(
    within(screen.container).getByRole("button", { name: accessibleName("Inspect source", false) }),
  );
});

it("shows a page source only in its own host and returns focus to the page control", async () => {
  using fixture = setup();
  await getSyntaxHighlighterPromise("text");
  const host = {};
  await using screen = await render(
    fixture.ui(
      <>
        <style>{appCss}</style>
        <button type="button">Inspect on page</button>
        <WorkspaceSourceDialog host={host} />
        {/* The thread's own dialog stays empty for a page source of the same thread. */}
        <WorkspaceSourceDialog
          threadRef={child}
          projectId={projectId}
          cwd={cwd}
          parentId={undefined}
        />
      </>,
    ),
  );
  const invoker = screen.getByRole("button", { name: "Inspect on page" });
  await asLocator(invoker).click();
  const origin = captureSourceOrigin({ view: window, projectId, panel: null });
  const panels = useRightPanelStore.getState().byThreadKey;

  const { result } = await requestSource(
    source({ host, origin, parentId: undefined }),
    () => undefined,
  );
  await expect(result).resolves.toEqual({ status: "completed" });
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  await pressKeys("{Escape}");
  await expect.element(anyDialog()).not.toBeAttached();
  await expect.element(invoker).toBeFocused();
  expect(useRightPanelStore.getState().byThreadKey).toBe(panels);
});
