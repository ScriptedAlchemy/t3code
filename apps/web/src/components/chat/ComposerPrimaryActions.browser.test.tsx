import "~/index.css";

import { createRef, type ComponentProps } from "react";
import { expect, it, rs } from "@rstest/core";
import { act, fakeTimers, render } from "../../../test/render";

rs.mock("~/hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
  useClientSettings: () => false,
}));
rs.mock("../SidebarStageBackdrop", () => ({
  StageBackdropButtonArt: () => null,
  useSidebarStageBackdropVariant: () => null,
}));

import {
  CollapsedComposerStopAction,
  ComposerPrimaryActions,
  type ComposerStopHandle,
} from "./ComposerPrimaryActions";
import { accessibleName } from "../../../test/browserActions";
import { within } from "@testing-library/dom";

function setup() {
  return {
    compact: true,
    canOperateThread: true,
    pendingAction: null,
    isRunning: true,
    canInterrupt: true,
    canResume: false,
    showPlanFollowUpPrompt: false,
    promptHasText: false,
    isSendBusy: false,
    sendDisabledReason: null,
    isEnvironmentUnavailable: false,
    isPreparingWorktree: false,
    hasSendableContent: false,
    onPreviousPendingQuestion: rs.fn(),
    onInterrupt: rs.fn(),
    onResume: rs.fn(),
    onSubmitMessage: rs.fn(),
    onImplementPlanInNewThread: rs.fn(),
  } satisfies ComponentProps<typeof ComposerPrimaryActions>;
}

it.each(["resume", "draft", "question"] as const)(
  "keeps repeat Stop clicks from reaching the action that replaces it (%s)",
  async (mode) => {
    const props = setup();
    const submit = rs.fn();
    const pendingAction =
      mode === "question"
        ? {
            questionIndex: 0,
            isLastQuestion: true,
            canAdvance: true,
            isResponding: false,
            isComplete: true,
          }
        : null;
    const view = (overrides: Partial<ComponentProps<typeof ComposerPrimaryActions>> = {}) => (
      <form
        style={{ display: "flex", justifyContent: "flex-end", width: "400px" }}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <ComposerPrimaryActions {...props} pendingAction={pendingAction} {...overrides} />
      </form>
    );
    await using screen = await render(view());
    using _timers = fakeTimers();
    const stop = within(screen.container).getByRole("button", {
      name: accessibleName("Stop generation", false),
    }) as HTMLButtonElement;
    const { x, y, width, height } = stop.getBoundingClientRect();
    const target = () =>
      document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button");
    await act(() => stop.click());
    await act(() =>
      (
        within(screen.container).getByRole("button", {
          name: accessibleName("Stopping", true),
        }) as HTMLButtonElement
      ).click(),
    );
    expect(
      within(screen.container).getByRole("button", { name: accessibleName("Stopping", true) }),
    ).toBeDisabled();
    expect(props.onInterrupt).toHaveBeenCalledTimes(1);
    await screen.rerender(
      view({
        isRunning: false,
        canInterrupt: false,
        canResume: true,
        hasSendableContent: mode === "draft",
      }),
    );
    const action = { resume: "Resume thread", draft: "Submit message", question: "Submit" }[mode];
    expect(
      within(screen.container).queryByRole("button", {
        name: accessibleName("Stop generation", false),
      }),
    ).toBeNull();
    expect(target()).toBe(
      within(screen.container).getByRole("button", { name: accessibleName(action, true) }),
    );
    await act(() => {
      for (let i = 0; i < 20; i++) target()?.click();
    });
    await act(() => rs.advanceTimersByTime(499));
    await act(() => target()?.click());
    expect(props.onResume).not.toHaveBeenCalled();
    expect(props.onSubmitMessage).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await act(() => rs.advanceTimersByTime(1));
    await act(() => target()?.click());
    expect(
      { resume: props.onResume, draft: props.onSubmitMessage, question: submit }[mode],
    ).toHaveBeenCalledTimes(1);
    await screen.rerender(view());
    expect(
      within(screen.container).getByRole("button", {
        name: accessibleName("Stop generation", false),
      }),
    ).toBeEnabled();
  },
);

it.each([
  ["Refine", true],
  ["Implement", false],
] as const)(
  "hands the %s click to the composer, which tells panels who sent it",
  async (name, promptHasText) => {
    const props = { ...setup(), showPlanFollowUpPrompt: true, promptHasText };
    await using screen = await render(<ComposerPrimaryActions {...props} />);
    await screen.getByRole("button", { name, exact: true }).click();
    expect(props.onSubmitMessage).toHaveBeenCalledOnce();
  },
);

it("shows a shortcut stop as Stopping without guarding the action that replaces Stop", async () => {
  const props = setup();
  const stopRef = createRef<ComposerStopHandle>();
  await using screen = await render(<ComposerPrimaryActions {...props} stopRef={stopRef} />);
  await act(() => stopRef.current?.requestStop());
  await act(() => stopRef.current?.requestStop());
  expect(
    within(screen.container).getByRole("button", { name: accessibleName("Stopping", true) }),
  ).toBeDisabled();
  expect(props.onInterrupt).toHaveBeenCalledTimes(1);
  await screen.rerender(
    <ComposerPrimaryActions
      {...props}
      stopRef={stopRef}
      isRunning={false}
      canInterrupt={false}
      canResume
    />,
  );
  await act(() =>
    (
      within(screen.container).getByRole("button", {
        name: accessibleName("Resume thread", false),
      }) as HTMLButtonElement
    ).click(),
  );
  expect(props.onResume).toHaveBeenCalledTimes(1);
});

it("allows retry after ten seconds and protects a late stop", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  using _timers = fakeTimers();
  await act(() =>
    (
      within(screen.container).getByRole("button", {
        name: accessibleName("Stop generation", false),
      }) as HTMLButtonElement
    ).click(),
  );
  await act(() => rs.advanceTimersByTime(9_999));
  expect(
    within(screen.container).getByRole("button", { name: accessibleName("Stopping", true) }),
  ).toBeDisabled();
  await act(() => rs.advanceTimersByTime(1));
  await act(() =>
    (
      within(screen.container).getByRole("button", {
        name: accessibleName("Stop generation", false),
      }) as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(
    <ComposerPrimaryActions {...props} isRunning={false} canInterrupt={false} canResume />,
  );
  await act(() =>
    (
      within(screen.container).getByRole("button", {
        name: accessibleName("Resume thread", false),
      }) as HTMLButtonElement
    ).click(),
  );
  expect(props.onInterrupt).toHaveBeenCalledTimes(2);
  expect(props.onResume).not.toHaveBeenCalled();
});

it("keeps a pending stop when the run id clears and resets it for a different run", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} runId="first" />);
  await act(() =>
    (
      within(screen.container).getByRole("button", {
        name: accessibleName("Stop generation", false),
      }) as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(<ComposerPrimaryActions {...props} runId={null} />);
  expect(
    within(screen.container).getByRole("button", { name: accessibleName("Stopping", true) }),
  ).toBeDisabled();
  await screen.rerender(<ComposerPrimaryActions {...props} runId="second" />);
  expect(
    within(screen.container).getByRole("button", {
      name: accessibleName("Stop generation", false),
    }),
  ).toBeEnabled();
});

it("swaps the collapsed composer's send button for Stop while a turn can be stopped", async () => {
  const onInterrupt = rs.fn();
  const onSend = rs.fn();
  const collapsed = (overrides: { canInterrupt?: boolean; hasSendableContent?: boolean } = {}) => (
    <CollapsedComposerStopAction
      canOperateThread
      canInterrupt={overrides.canInterrupt ?? true}
      runId="run"
      hasSendableContent={overrides.hasSendableContent ?? false}
      isEditingQueuedMessage={false}
      onInterrupt={onInterrupt}
    >
      <button type="button" onClick={onSend}>
        Send message
      </button>
    </CollapsedComposerStopAction>
  );
  await using screen = await render(collapsed({ hasSendableContent: true }));
  await expect.element(screen.getByRole("button", { name: "Send message" })).toBeVisible();
  await screen.rerender(collapsed());
  using _timers = fakeTimers();
  await act(() =>
    (
      within(screen.container).getByRole("button", {
        name: accessibleName("Stop generation", false),
      }) as HTMLButtonElement
    ).click(),
  );
  expect(onInterrupt).toHaveBeenCalledTimes(1);
  expect(
    within(screen.container).getByRole("button", { name: accessibleName("Stopping", true) }),
  ).toBeDisabled();
  await screen.rerender(collapsed({ canInterrupt: false }));
  const send = within(screen.container).getByRole("button", {
    name: accessibleName("Send message", false),
  }) as HTMLButtonElement;
  await act(() => send.click());
  await act(() => rs.advanceTimersByTime(499));
  await act(() => send.click());
  expect(onSend).not.toHaveBeenCalled();
  await act(() => rs.advanceTimersByTime(1));
  await act(() => send.click());
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(
    within(screen.container).getByRole("button", { name: accessibleName("Send message", false) }),
  ).toBe(send);
});

it("previews the action the held modifier selects after paste resets shortcut state", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} hasSendableContent />);
  const send = () =>
    within(screen.container).getByRole("button", { name: /(Steer|Queue) message/ });
  const modifier = navigator.platform.toLowerCase().includes("mac") ? "metaKey" : "ctrlKey";
  const key = modifier === "metaKey" ? "Meta" : "Control";

  await act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, [modifier]: true }));
    window.dispatchEvent(new Event("paste"));
    send().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, [modifier]: true }));
  });
  expect(send()).toHaveAccessibleName("Queue message");

  await act(() => window.dispatchEvent(new KeyboardEvent("keyup", { key })));
  expect(send()).toHaveAccessibleName("Steer message");
});
