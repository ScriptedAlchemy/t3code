import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useLayoutEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { COMPOSER_TYPING_IDLE_MS } from "../chat/composerTypingGuard";
import { useOperatorPresenceSnapshot } from "./useOperatorPresence";

const environment = EnvironmentId.make("presence-environment");
const project = ProjectId.make("presence-project");
const first = scopeThreadRef(environment, ThreadId.make("first"));
const second = scopeThreadRef(environment, ThreadId.make("second"));

function Column(props: { thread: typeof first }) {
  return (
    <section data-chat-thread-key={scopedThreadKey(props.thread)} data-chat-project-id={project}>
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
  onPaint?: (snapshot: ReturnType<typeof useOperatorPresenceSnapshot>) => void;
}) {
  const presence = useOperatorPresenceSnapshot(window, props.thread, project, props.generation);
  useLayoutEffect(() => props.onPaint?.(presence));
  return <output aria-label={props.label}>{presence.value ?? "inactive"}</output>;
}

it("starts a fresh presence observation on a generation or thread change", async () => {
  const paint = vi.fn<(snapshot: ReturnType<typeof useOperatorPresenceSnapshot>) => void>();
  const ui = (thread: typeof first, generation: string | null) => (
    <>
      <Column thread={first} />
      <Panel label="presence" thread={thread} generation={generation} onPaint={paint} />
    </>
  );
  await using screen = await render(ui(first, "original"));
  await screen.getByRole("textbox", { name: "first" }).click();
  const indicator = screen.getByLabelText("presence");
  await expect.element(indicator).toHaveTextContent("focused");
  await userEvent.keyboard("a");
  await expect.element(indicator).toHaveTextContent("composing");
  const readOriginal = paint.mock.lastCall![0].read;
  expect(readOriginal()).toBe("composing");

  paint.mockClear();
  await screen.rerender(ui(first, "replacement"));
  expect(paint.mock.calls.map(([presence]) => presence.value)).not.toContain("composing");
  expect(readOriginal()).toBeUndefined();
  await expect.element(indicator).toHaveTextContent("focused");

  await userEvent.keyboard("b");
  await expect.element(indicator).toHaveTextContent("composing");
  const readReplacement = paint.mock.lastCall![0].read;
  paint.mockClear();
  await screen.rerender(ui(second, "replacement"));
  expect(paint.mock.calls.map(([presence]) => presence.value)).not.toContain("composing");
  expect(readReplacement()).toBeUndefined();
  await expect.element(indicator).toHaveTextContent("inactive");
  await screen.rerender(ui(first, "original"));
  await expect.element(indicator).toHaveTextContent("focused");
  expect(readOriginal()).toBeUndefined();
  const readCurrent = paint.mock.lastCall![0].read;
  expect(readCurrent()).toBe("focused");
  await screen.unmount();
  expect(readCurrent()).toBeUndefined();
});

it("reports recent trusted input only to the visible owning column", async () => {
  const paint = vi.fn<(snapshot: ReturnType<typeof useOperatorPresenceSnapshot>) => void>();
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
  const firstPresence = screen.getByLabelText("first presence");
  const secondPresence = screen.getByLabelText("second presence");
  await editor.click();
  await expect.element(firstPresence).toHaveTextContent("focused");
  await userEvent.click(screen.getByRole("textbox", { name: "other first" }));
  await userEvent.keyboard("z");
  await expect.element(firstPresence).toHaveTextContent("focused");
  await editor.click();
  await act(() => editor.element().dispatchEvent(new InputEvent("input", { bubbles: true })));
  expect(firstPresence.element().textContent).toBe("focused");

  using _timers = fakeTimers();
  const insert = () => act(() => document.execCommand("insertText", false, "a"));
  await insert();
  expect(firstPresence.element().textContent).toBe("composing");
  const retainedRead = paint.mock.lastCall![0].read;
  expect(retainedRead()).toBe("composing");
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(firstPresence.element().textContent).toBe("inactive");
  expect(retainedRead()).toBeUndefined();
  visibility.mockReturnValue("visible");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(firstPresence.element().textContent).toBe("focused");
  expect(retainedRead()).toBe("focused");
  expect(secondPresence.element().textContent).toBe("inactive");
  await act(() => vi.advanceTimersByTime(COMPOSER_TYPING_IDLE_MS - 1));
  await insert();
  await act(() => vi.advanceTimersByTime(1));
  expect(firstPresence.element().textContent).toBe("composing");
  await act(() => vi.advanceTimersByTime(COMPOSER_TYPING_IDLE_MS));
  expect(firstPresence.element().textContent).toBe("focused");
  await insert();
  await screen.rerender(ui(true));
  expect(firstPresence.element().textContent).toBe("inactive");
  await screen.rerender(ui(false));
  expect(firstPresence.element().textContent).toBe("focused");
  await act(() =>
    (screen.getByRole("textbox", { name: "second" }).element() as HTMLElement).focus(),
  );
  expect(firstPresence.element().textContent).toBe("inactive");
  expect(secondPresence.element().textContent).toBe("focused");
});
