import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useLayoutEffect, useRef, useState } from "react";
import { expect, it, rs } from "@rstest/core";

import { act, fakeTimers, render } from "../../../test/render";
import { useFocusComposerOnThreadOpen } from "./useFocusComposerOnThreadOpen";
import { accessibleName } from "../../../test/browserActions";
import { within } from "@testing-library/dom";

function ThreadProbe(props: { threadId: string }) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useFocusComposerOnThreadOpen(
    scopeThreadRef(EnvironmentId.make("rename"), ThreadId.make(props.threadId)),
    root,
    true,
    false,
    () => composerRef.current?.focus(),
  );
  return (
    <div ref={setRoot}>
      <div data-sidebar-row="thread:beta">
        <input aria-label="Thread title" />
      </div>
      <textarea aria-label="Message" ref={composerRef} />
    </div>
  );
}

// regression: #27195 double-clicking another thread's row lost its rename field to the composer
it("keeps the sidebar rename input when a double-click opens another thread", async () => {
  // Focus lands immediately on mount and must not steal a rename input on the next frame either.
  using _frames = fakeTimers();
  await using screen = await render(<ThreadProbe threadId="alpha" />, {
    // A bare hook probe; nothing here navigates.
    router: false,
  });
  expect(document.activeElement).toBe(
    within(screen.container).getByRole("textbox", { name: accessibleName("Message", false) }),
  );

  const renameInput = screen.getByRole("textbox", { name: "Thread title" });
  within(screen.container)
    .getByRole("textbox", { name: accessibleName("Thread title", false) })
    .focus();
  await screen.rerender(<ThreadProbe threadId="beta" />);
  await act(() => rs.advanceTimersToNextFrame());
  await expect.element(renameInput).toBeFocused();
});

function RequestProbe() {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const requestRef = useRef<HTMLButtonElement>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  // An opened request can take focus between the commit and the composer's passive effect.
  useLayoutEffect(() => requestRef.current?.focus(), []);
  useFocusComposerOnThreadOpen(
    scopeThreadRef(EnvironmentId.make("request"), ThreadId.make("child")),
    root,
    true,
    false,
    () => composerRef.current?.focus(),
  );
  return (
    <div ref={setRoot}>
      <div data-runtime-request-id="request-1">
        <button type="button" ref={requestRef}>
          Approve
        </button>
      </div>
      <textarea aria-label="Message" ref={composerRef} />
    </div>
  );
}

it("leaves focus on a request that was opened in the thread", async () => {
  await using screen = await render(<RequestProbe />, { router: false });
  await expect.element(screen.getByRole("button", { name: "Approve" })).toBeFocused();
});
