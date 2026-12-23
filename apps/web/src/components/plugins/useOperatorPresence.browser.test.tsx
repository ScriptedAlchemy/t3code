import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import { expect, it, rs } from "@rstest/core";

import { act, fakeTimers, render } from "../../../test/render";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { COMPOSER_TYPING_IDLE_MS } from "../chat/composerTypingGuard";
import { OPERATOR_ACTIVITY_IDLE_MS } from "./operatorActivity";
import { useOperatorPresenceSnapshot } from "./useOperatorPresence";
import { within } from "@testing-library/dom";
import { pressKeys, accessibleName } from "../../../test/browserActions";

const environment = EnvironmentId.make("presence-environment");
const project = ProjectId.make("presence-project");
const first = scopeThreadRef(environment, ThreadId.make("first"));
const second = scopeThreadRef(environment, ThreadId.make("second"));

function Column(props: { thread: typeof first; projectId?: ProjectId }) {
  return (
    <section
      data-chat-column
      data-chat-thread-key={scopedThreadKey(props.thread)}
      data-chat-project-id={props.projectId ?? project}
    >
      <form data-chat-composer-form>
        <input aria-label={props.thread.threadId} data-testid="composer-editor" />
      </form>
      <input aria-label={`other ${props.thread.threadId}`} />
    </section>
  );
}

function Panel(props: {
  label: string;
  thread: typeof first;
  generation: string | null;
  projectId?: ProjectId;
  view?: Window;
  onPaint?: (snapshot: ReturnType<typeof useOperatorPresenceSnapshot>) => void;
}) {
  const presence = useOperatorPresenceSnapshot(
    props.view ?? window,
    props.thread,
    props.projectId ?? project,
    props.generation,
  );
  useLayoutEffect(() => props.onPaint?.(presence));
  return (
    <>
      <output aria-label={props.label}>{presence.value ?? "inactive"}</output>
      <output aria-label={props.label + " activity"}>
        {presence.activity?.kind ?? "inactive"}
      </output>
    </>
  );
}

it("starts a fresh presence observation on a generation or thread change", async () => {
  const paint = rs.fn<(snapshot: ReturnType<typeof useOperatorPresenceSnapshot>) => void>();
  const ui = (thread: typeof first, generation: string | null) => (
    <>
      <Column thread={first} />
      <Panel label="presence" thread={thread} generation={generation} onPaint={paint} />
    </>
  );
  await using screen = await render(ui(first, "original"));
  await screen.getByRole("textbox", { name: "first" }).click();
  const indicator = screen.getByLabel("presence", { exact: true });
  await expect.element(indicator).toContainText("focused");

  // Composing ends after a pause, which a slow machine can take between two steps.
  using _timers = fakeTimers();
  const insert = () => act(() => document.execCommand("insertText", false, "a"));
  await insert();
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("composing");
  const readOriginal = paint.mock.lastCall![0].read;
  expect(readOriginal()).toBe("composing");

  paint.mockClear();
  await screen.rerender(ui(first, "replacement"));
  expect(paint.mock.calls.map(([presence]) => presence.value)).not.toContain("composing");
  expect(readOriginal()).toBeUndefined();
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("focused");

  await insert();
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("composing");
  const readReplacement = paint.mock.lastCall![0].read;
  paint.mockClear();
  await screen.rerender(ui(second, "replacement"));
  expect(paint.mock.calls.map(([presence]) => presence.value)).not.toContain("composing");
  expect(readReplacement()).toBeUndefined();
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("inactive");
  await screen.rerender(ui(first, "original"));
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("focused");
  expect(readOriginal()).toBeUndefined();
  const readCurrent = paint.mock.lastCall![0].read;
  expect(readCurrent()).toBe("focused");
  await screen.unmount();
  expect(readCurrent()).toBeUndefined();
});

it("reports recent trusted input only to the visible owning column", async () => {
  const paint = rs.fn<(snapshot: ReturnType<typeof useOperatorPresenceSnapshot>) => void>();
  const ui = (hidden: boolean) => (
    <>
      <Column thread={first} />
      <Column thread={second} />
      <HiddenThreadContext value={hidden}>
        <Panel label="first presence" thread={first} generation="shared" onPaint={paint} />
      </HiddenThreadContext>
      <Panel label="second presence" thread={second} generation="shared" />
    </>
  );
  await using screen = await render(ui(false));
  const editor = screen.getByRole("textbox", { name: "first" });
  const firstPresence = screen.getByLabel("first presence", { exact: true });
  await editor.click();
  await expect.element(firstPresence).toContainText("focused");
  await screen.getByRole("textbox", { name: "other first" }).click();
  await pressKeys("z");
  await expect.element(firstPresence).toContainText("focused");
  await editor.click();
  await act(() =>
    within(screen.container)
      .getByRole("textbox", { name: accessibleName("first", false) })
      .dispatchEvent(new InputEvent("input", { bubbles: true })),
  );
  expect(within(screen.container).getByLabelText("first presence").textContent).toBe("focused");

  using _timers = fakeTimers();
  const insert = () => act(() => document.execCommand("insertText", false, "a"));
  await insert();
  expect(within(screen.container).getByLabelText("first presence").textContent).toBe("composing");
  const retainedRead = paint.mock.lastCall![0].read;
  expect(retainedRead()).toBe("composing");
  using visibility = rs.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(within(screen.container).getByLabelText("first presence").textContent).toBe("inactive");
  expect(retainedRead()).toBeUndefined();
  visibility.mockReturnValue("visible");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(within(screen.container).getByLabelText("first presence").textContent).toBe("focused");
  expect(retainedRead()).toBe("focused");
  expect(within(screen.container).getByLabelText("second presence").textContent).toBe("inactive");
  await act(() => rs.advanceTimersByTime(COMPOSER_TYPING_IDLE_MS - 1));
  await insert();
  await act(() => rs.advanceTimersByTime(1));
  expect(within(screen.container).getByLabelText("first presence").textContent).toBe("composing");
  await act(() => rs.advanceTimersByTime(COMPOSER_TYPING_IDLE_MS));
  expect(within(screen.container).getByLabelText("first presence").textContent).toBe("focused");
  await insert();
  await screen.rerender(ui(true));
  expect(within(screen.container).getByLabelText("first presence").textContent).toBe("inactive");
  await screen.rerender(ui(false));
  expect(within(screen.container).getByLabelText("first presence").textContent).toBe("focused");
  await act(() =>
    (
      within(screen.container).getByRole("textbox", {
        name: accessibleName("second", false),
      }) as HTMLElement
    ).focus(),
  );
  expect(within(screen.container).getByLabelText("first presence").textContent).toBe("inactive");
  expect(within(screen.container).getByLabelText("second presence").textContent).toBe("focused");
});

it("expires completed actions and withdraws retained signals on project, environment, and availability changes", async () => {
  const paint = rs.fn<(snapshot: ReturnType<typeof useOperatorPresenceSnapshot>) => void>();
  const ui = (thread: typeof first, projectId: ProjectId, generation: string | null) => (
    <>
      <Column thread={first} />
      <Panel
        label="presence"
        thread={thread}
        projectId={projectId}
        generation={generation}
        onPaint={paint}
      />
    </>
  );
  await using screen = await render(ui(first, project, "ready"));
  const editor = screen.getByRole("textbox", { name: "first" });
  const presence = screen.getByLabel("presence", { exact: true });
  await editor.click();
  await expect.element(presence).toContainText("focused");
  const column = within(screen.container)
    .getByRole("textbox", { name: accessibleName("first", false) })
    .closest("[data-chat-column]")!;
  const report = (kind: "sent" | "approved") =>
    act(() => column.dispatchEvent(new CustomEvent("t3:operator-action", { detail: { kind } })));

  using _timers = fakeTimers();
  await report("sent");
  expect(
    within(screen.container).getByLabelText("presence activity", { exact: false }).textContent,
  ).toBe("sent");
  await act(() => rs.advanceTimersByTime(OPERATOR_ACTIVITY_IDLE_MS));
  expect(
    within(screen.container).getByLabelText("presence activity", { exact: false }).textContent,
  ).toBe("focused");

  await report("approved");
  await act(() => column.setAttribute("data-chat-column-maximized-away", "true"));
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("inactive");
  expect(
    within(screen.container).getByLabelText("presence activity", { exact: false }).textContent,
  ).toBe("inactive");
  await act(() => column.setAttribute("data-chat-column-maximized-away", "false"));
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("focused");
  await report("approved");
  const retained = paint.mock.lastCall![0];
  expect(retained.readActivity()?.kind).toBe("approved");
  await screen.rerender(ui(first, ProjectId.make("other-project"), "ready"));
  expect(retained.read()).toBeUndefined();
  expect(retained.readActivity()).toBeUndefined();
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("inactive");
  expect(
    within(screen.container).getByLabelText("presence activity", { exact: false }).textContent,
  ).toBe("inactive");

  await screen.rerender(ui(first, project, "ready"));
  await act(() => document.execCommand("insertText", false, "a"));
  const composing = paint.mock.lastCall![0];
  expect(composing.read()).toBe("composing");
  await screen.rerender(
    ui(scopeThreadRef(EnvironmentId.make("other-environment"), first.threadId), project, "ready"),
  );
  expect(composing.read()).toBeUndefined();
  expect(composing.readActivity()).toBeUndefined();
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("inactive");

  await screen.rerender(ui(first, project, "ready"));
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("focused");
  const focused = paint.mock.lastCall![0];
  await screen.rerender(ui(first, project, null));
  expect(focused.read()).toBeUndefined();
  expect(focused.readActivity()).toBeUndefined();
  expect(within(screen.container).getByLabelText("presence").textContent).toBe("inactive");
  expect(
    within(screen.container).getByLabelText("presence activity", { exact: false }).textContent,
  ).toBe("inactive");
});

it("moves observation to the document that now owns the workspace", async () => {
  using cleanup = new DisposableStack();
  const frame = document.createElement("iframe");
  document.body.append(frame);
  cleanup.defer(() => frame.remove());
  const view = frame.contentWindow!;
  const paint = rs.fn<(snapshot: ReturnType<typeof useOperatorPresenceSnapshot>) => void>();
  const ui = (owner: Window) => (
    <>
      <Column thread={first} />
      {createPortal(<Column thread={first} />, view.document.body)}
      <Panel label="presence" thread={first} generation="ready" view={owner} onPaint={paint} />
    </>
  );
  await using screen = await render(ui(window));
  await screen.getByRole("textbox", { name: "first" }).click();
  const indicator = screen.getByLabel("presence", { exact: true });
  await expect.element(indicator).toContainText("focused");
  const retained = paint.mock.lastCall![0];
  await screen.rerender(ui(view));
  expect(retained.read()).toBeUndefined();
  await expect.element(indicator).toContainText("inactive");
  await act(() =>
    view.document.querySelector<HTMLInputElement>('input[aria-label="first"]')!.focus(),
  );
  await expect.element(indicator).toContainText("focused");
  expect(retained.read()).toBeUndefined();
  await screen.getByRole("textbox", { name: "first" }).click();
  await expect.element(indicator).toContainText("inactive");
});
