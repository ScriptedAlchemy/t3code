import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
  PlanId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
  type RuntimeMode,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { makeUnconfirmedSideChatForks } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  DraftId,
  readComposerDraftPrompt,
  type SavedSend,
  selectSavedSends,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { draftSendState } from "~/components/chat/chatViewSend";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useOperatorPresenceSnapshot } from "~/components/plugins/useOperatorPresence";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { getRouter } from "~/router";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { environmentThreadDetails } from "~/state/threads";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  abandonPendingCommand,
  answerRpc,
  dispatchedCommands,
  dropConnection,
  installFakeEnvironment,
  publishFakeThreads,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { act, render, stubGlobal } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/**
 * Accepts every attachment upload without sending its bytes, once `until` settles, until disposed.
 * Uploads fail if it rejects.
 */
function acceptAttachmentUploads(until?: Promise<void>): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    void Promise.resolve(until).then(
      () => this.dispatchEvent(new ProgressEvent("load")),
      () => this.dispatchEvent(new ProgressEvent("error")),
    );
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("Start without waiting for status");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Preview shot.png" })).toBeEnabled();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a rejected send leaves the timeline and tells panels nothing, unlike an accepted one", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  let hold = true;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => hold && command.type === "message.dispatch",
  });
  const actions = vi.fn((event: Event) => "detail" in event && event.detail);
  document.addEventListener("t3:operator-action", actions);
  using _actions = {
    [Symbol.dispose]: () => document.removeEventListener("t3:operator-action", actions),
  };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");

  expect(actions).not.toHaveBeenCalled();
  hold = false;
  // A script pressing the button sends, and tells panels nothing.
  document
    .querySelector<HTMLButtonElement>('[data-chat-composer-form] button[type="submit"]')!
    .click();
  await expect.poll(() => editor.element().textContent).toBe("");
  await userEvent.click(editor);
  await userEvent.keyboard("Typed by hand{Enter}");
  await vi.waitFor(() => expect(actions).toHaveReturnedWith({ kind: "sent" }));
  expect(actions).toHaveBeenCalledOnce();
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer shows Stop as Stopping, like a click", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

/** A thread on gpt-5.4 in chat mode with full access, whose composer picks otherwise for `/side`. */
async function renderSideChatDraft(
  name: string,
  runtimeMode: RuntimeMode,
  options: Parameters<typeof installFakeEnvironment>[1],
  /** A side chat an earlier start made without learning that it did. */
  unconfirmed?: FakeThread,
  beforeSend?: (threadRef: ScopedThreadRef) => void,
  message: {
    readonly prompt: string;
    readonly image?: false;
    readonly plans?: FakeThread["plans"];
  } = { prompt: "/side what is this?" },
) {
  const history = threadWithHistory(name, 1);
  const thread = message.plans ? { ...history, plans: message.plans } : history;
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  if (unconfirmed) {
    makeUnconfirmedSideChatForks(() => window.sessionStorage).write(threadRef, {
      targetThreadId: unconfirmed.id,
      commandId: CommandId.make(`${name}-fork`),
    });
  }
  const environment = installFakeEnvironment(
    unconfirmed ? [thread, unconfirmed] : [thread],
    options,
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    planModeEnabled: true,
  });
  const store = useComposerDraftStore.getState();
  store.setModelSelection(
    threadRef,
    { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    { explicit: true, replaceOptions: true },
  );
  store.setRuntimeMode(threadRef, runtimeMode);
  store.setInteractionMode(threadRef, "plan");
  store.setPrompt(threadRef, message.prompt);
  const file = new File([PNG], "shot.png", { type: "image/png" });
  const images: Parameters<typeof store.addImages>[1] = [
    {
      type: "image",
      id: `${name}-image`,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
      previewUrl: URL.createObjectURL(file),
    },
  ];
  if (message.image !== false) store.addImages(threadRef, images);
  beforeSend?.(threadRef);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  let app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await page
    .getByRole("button", { name: message.plans ? "Refine" : "Submit message", exact: true })
    .click();
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  // An ordinary message shows its image in the timeline.
  if (message.prompt.startsWith("/side"))
    await expect.element(page.getByRole("img", { name: "shot.png" })).not.toBeInTheDocument();
  return {
    thread,
    threadRef,
    store,
    /** Starts a page from what this one saved. `stop` ends its send first, as a reload does. */
    async reload(stop: () => unknown = () => rejectPendingCommand("The page is gone.")) {
      window.dispatchEvent(new Event("beforeunload"));
      const saved = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)!;
      const { sendInFlight } = draftSendState(scopedThreadKey(threadRef));
      await stop();
      await vi.waitFor(() => expect(sendInFlight.current).toBe(false));
      await app[Symbol.asyncDispose]();
      localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, saved);
      await useComposerDraftStore.persist.rehydrate();
      app = await render(<AppRoot router={router} />, { router: false });
      await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
      return saved;
    },
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

/** The settings and messages sent to the side chat of the last fork. */
function sideChatCommands() {
  const target = dispatchedCommands().findLast((command) => command.type === "thread.fork");
  return dispatchedCommands().filter(
    (command) =>
      (command.type === "thread.runtime-mode.set" ||
        command.type === "thread.interaction-mode.set" ||
        command.type === "message.dispatch") &&
      command.threadId === target?.targetThreadId,
  );
}

it.each([
  { change: "nothing", runtimeMode: "approval-required", afterSend: () => {} },
  {
    change: "the model",
    runtimeMode: "approval-required",
    afterSend: (store, threadRef) =>
      store.setModelSelection(
        threadRef,
        { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        { explicit: true, replaceOptions: true },
      ),
  },
  {
    change: "wider permissions",
    runtimeMode: "approval-required",
    afterSend: (store, threadRef) => store.setRuntimeMode(threadRef, "full-access"),
  },
  {
    change: "narrower permissions",
    runtimeMode: "full-access",
    afterSend: (store, threadRef) => store.setRuntimeMode(threadRef, "approval-required"),
  },
  {
    change: "chat mode",
    runtimeMode: "approval-required",
    afterSend: (store, threadRef) => store.setInteractionMode(threadRef, "default"),
  },
] satisfies ReadonlyArray<{
  change: string;
  runtimeMode: RuntimeMode;
  afterSend: (
    store: ReturnType<typeof useComposerDraftStore.getState>,
    ref: ScopedThreadRef,
  ) => void;
}>)(
  "/side starts with the settings at Send when the user picks $change during its upload",
  async ({ change, runtimeMode, afterSend }) => {
    const upload = Promise.withResolvers<void>();
    using _uploads = acceptAttachmentUploads(upload.promise);
    await using draft = await renderSideChatDraft(
      `side-settings-${change.replace(" ", "-")}`,
      runtimeMode,
      {
        acceptCommands: true,
      },
    );
    afterSend(draft.store, draft.threadRef);
    const [send] = selectSavedSends(draft.threadRef)(useComposerDraftStore.getState());
    upload.resolve();

    await vi.waitFor(() =>
      expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
    );
    // Where a second window would send it too.
    expect(sideChatCommands()[0]).toMatchObject({ threadId: send!.deliveries[0].threadId });
    expect(sideChatCommands()).toEqual([
      // The side chat inherits full access from its thread.
      ...(runtimeMode === "full-access"
        ? []
        : [expect.objectContaining({ type: "thread.runtime-mode.set", runtimeMode })]),
      expect.objectContaining({ type: "thread.interaction-mode.set", interactionMode: "plan" }),
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ model: "gpt-5.5" }),
      }),
    ]);
  },
);

it.each([
  { earlier: "is still empty", started: false },
  { earlier: "turns out to have its own run", started: true },
])(
  "/side keeps the settings at Send when the side chat of an unconfirmed start $earlier",
  async ({ started }) => {
    const name = `side-unconfirmed-${started ? "started" : "empty"}`;
    const unconfirmed: FakeThread = {
      ...threadWithHistory(`${name}-earlier`, started ? 1 : 0),
      sideChatOf: ThreadId.make(name),
      // Unknown to this client until its fork is resent.
      ...(started ? { olderSettled: true as const } : {}),
    };
    const upload = Promise.withResolvers<void>();
    using _uploads = acceptAttachmentUploads(upload.promise);
    await using draft = await renderSideChatDraft(
      name,
      "approval-required",
      { acceptCommands: true },
      unconfirmed,
    );
    draft.store.setModelSelection(
      draft.threadRef,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      { explicit: true, replaceOptions: true },
    );
    draft.store.setRuntimeMode(draft.threadRef, "full-access");
    upload.resolve();

    await vi.waitFor(() =>
      expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
    );
    const forks = dispatchedCommands().filter((command) => command.type === "thread.fork");
    expect(forks).toHaveLength(started ? 2 : 1);
    expect(forks[0]?.targetThreadId).toBe(unconfirmed.id);
    // Either side chat has full access until told otherwise.
    expect(sideChatCommands()).toEqual([
      expect.objectContaining({
        type: "thread.runtime-mode.set",
        runtimeMode: "approval-required",
      }),
      expect.objectContaining({ type: "thread.interaction-mode.set", interactionMode: "plan" }),
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ model: "gpt-5.5" }),
      }),
    ]);
  },
);

it.each([
  { setting: "permissions", refused: "thread.runtime-mode.set", runtimeMode: "approval-required" },
  { setting: "plan mode", refused: "thread.interaction-mode.set", runtimeMode: "full-access" },
] as const)(
  "/side puts the message back when its side chat cannot take the $setting at Send",
  async ({ refused, runtimeMode }) => {
    using _uploads = acceptAttachmentUploads();
    await using draft = await renderSideChatDraft(refused.replaceAll(".", "-"), runtimeMode, {
      acceptCommands: true,
      holdCommand: (command) => command.type === refused,
    });
    await vi.waitFor(() =>
      expect(dispatchedCommands().map((command) => command.type)).toContain(refused),
    );
    await rejectPendingCommand("The setting is unavailable.");

    const fork = dispatchedCommands().find((command) => command.type === "thread.fork");
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "thread.delete",
          threadId: fork?.targetThreadId,
          onlyIfUnused: true,
        }),
      ),
    );
    expect(sideChatCommands().map((command) => command.type)).toEqual([refused]);
    await expect.element(page.getByText("The setting is unavailable.")).toBeVisible();
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?");
    // The same message still, so a second window that has it too cannot run it again.
    expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toMatchObject([
      { shown: { now: { prompt: "/side what is this?" } } },
    ]);
  },
);

it.each([
  { refused: "thread.fork" },
  { refused: "thread.runtime-mode.set" },
  { refused: "message.dispatch" },
] as const)(
  "a /side message can still be sent as it was after a refused $refused",
  async ({ refused }) => {
    using _uploads = acceptAttachmentUploads();
    using _messages = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
      ({ threadId }: { readonly threadId: ThreadId }) =>
        Effect.fail(
          new OrchestrationV2GetThreadProjectionError({ threadId, message: "No such thread" }),
        ),
    );
    let refusing = true;
    await using draft = await renderSideChatDraft(
      `side-refused-${refused.replaceAll(".", "-")}`,
      "approval-required",
      { acceptCommands: true, holdCommand: (command) => refusing && command.type === refused },
    );
    const commands = <T extends string>(type: T) =>
      dispatchedCommands().filter(
        (command): command is Extract<typeof command, { type: T }> => command.type === type,
      );
    await vi.waitFor(() => expect(commands(refused)).toHaveLength(1));
    const [{ deliveries }] = selectSavedSends(draft.threadRef)(
      useComposerDraftStore.getState(),
    ) as [SavedSend];
    draft.store.setRuntimeMode(draft.threadRef, "full-access");
    draft.store.setInteractionMode(draft.threadRef, "default");
    // Not proof that the server has not got it: a database error after the save reads the same.
    await rejectPendingCommand("Not now.");
    refusing = refused === "message.dispatch";
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    await page.getByRole("button", { name: "Submit message", exact: true }).click();

    const [fork, forkAgain] = await vi.waitFor(() => {
      expect(commands("thread.fork")).toHaveLength(2);
      return commands("thread.fork");
    });
    // The server repeats its refusal of an id, so a new side chat needs a new one.
    expect(forkAgain!.commandId).not.toBe(fork!.commandId);
    if (refused === "message.dispatch") {
      await vi.waitFor(() => expect(commands("message.dispatch")).toHaveLength(2));
      // This is: the receipt says so. The message goes on under its next ids by itself.
      refusing = false;
      const receipt = new Error("Command was previously rejected.");
      receipt.name = "OrchestratorCommandPreviouslyRejectedError";
      await rejectPendingCommand("Failed to dispatch orchestration V2 command", receipt);
    }
    await vi.waitFor(() =>
      expect(commands("message.dispatch").map(({ commandId }) => commandId)).toEqual(
        refused === "message.dispatch"
          ? [
              deliveries[0].commandId,
              deliveries[0].commandId,
              // Any window that hears of the refusal derives the same next id.
              `${deliveries[0].commandId}~1`,
            ]
          : [deliveries[0].commandId],
      ),
    );
    const sent = commands("message.dispatch").at(-1)!;
    expect(sent.threadId).toBe(forkAgain!.targetThreadId);
    expect(sent.messageId).toBe(deliveries[0].messageId);
    // What it was sent with, not what the user picked since.
    expect(sideChatCommands()).toMatchObject([
      { type: "thread.runtime-mode.set", runtimeMode: "approval-required" },
      { type: "thread.interaction-mode.set", interactionMode: "plan" },
      { type: "message.dispatch", modelSelection: { model: "gpt-5.5" } },
      ...(refused === "message.dispatch" ? [{ type: "message.dispatch" }] : []),
    ]);
    // Nothing is left of the first side chat; the second has the message.
    expect(commands("thread.delete")).toMatchObject(
      refused === "thread.fork" ? [] : [{ threadId: fork!.targetThreadId, onlyIfUnused: true }],
    );
    // The thread keeps what the user picked for it.
    await vi.waitFor(() =>
      expect(draft.store.getComposerDraft(draft.threadRef)).toMatchObject({
        prompt: "",
        runtimeMode: "full-access",
        interactionMode: "default",
      }),
    );
  },
);

it.each([
  { failure: "a busy database", cause: "OrchestratorDispatchError" },
  { failure: "a server shutting down", cause: "ServerRuntimeStartupError" },
])(
  "a /side message runs once through $failure while sending and while retrying",
  async ({ failure, cause: name }) => {
    using _uploads = acceptAttachmentUploads();
    let saved = false;
    using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => {
      const message = dispatchedCommands().find((command) => command.type === "message.dispatch");
      return Effect.succeed({
        runs: saved ? [{ userMessageId: message!.messageId }] : [],
        messages: [],
        turnItems: [],
      });
    });
    await using draft = await renderSideChatDraft(
      `side-${failure.replaceAll(" ", "-")}`,
      "full-access",
      {
        acceptCommands: true,
        holdCommand: (command) => command.type === "message.dispatch",
      },
    );
    const sent = () =>
      dispatchedCommands().flatMap((command) =>
        command.type === "message.dispatch" ? [command] : [],
      );
    const fail = () => {
      const cause = new Error("Not now.");
      cause.name = name;
      return rejectPendingCommand("Failed to dispatch orchestration V2 command", cause);
    };
    const comesBack = () =>
      vi.waitFor(() =>
        expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?"),
      );
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    await fail();
    await comesBack();
    await page.getByRole("button", { name: "Submit message", exact: true }).click();
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    // This time the server had saved the message before it failed.
    saved = true;
    await fail();
    await vi.waitFor(() =>
      expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toEqual([]),
    );
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
    // The server knows it by its ids, so neither attempt can run beside the other.
    const { commandId, messageId } = sent()[0]!;
    expect(sent()).toMatchObject([
      { commandId, messageId },
      { commandId, messageId },
    ]);
  },
);

it("an ordinary message after /side keeps what the user picked for the thread", async () => {
  using _uploads = acceptAttachmentUploads();
  await using draft = await renderSideChatDraft("side-then-ordinary", "approval-required", {
    acceptCommands: true,
  });
  const sent = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch" ? [command] : [],
    );
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  await vi.waitFor(() =>
    expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toEqual([]),
  );
  // The side chat covers the narrow page's composer.
  useRightPanelStore.getState().close(draft.threadRef);
  draft.store.setPrompt(draft.threadRef, "carry on");
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() => expect(sent()).toHaveLength(2));
  expect(sent()[1]).toMatchObject({
    threadId: draft.threadRef.threadId,
    modelSelection: { model: "gpt-5.5" },
  });
  expect(
    dispatchedCommands().filter(
      (command) => "threadId" in command && command.threadId === draft.threadRef.threadId,
    ),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "thread.runtime-mode.set",
        runtimeMode: "approval-required",
      }),
      expect.objectContaining({ type: "thread.interaction-mode.set", interactionMode: "plan" }),
    ]),
  );
});

it("losing the environment during a /side send brings the message back", async () => {
  using _uploads = acceptAttachmentUploads();
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => Effect.never);
  let gone = false;
  await using draft = await renderSideChatDraft("side-environment-lost", "full-access", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.fork",
    openSession: (session) => (gone ? Effect.never : Effect.succeed(session)),
  });
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.fork"),
  );
  gone = true;
  dropConnection(new ConnectionTransientError({ reason: "transport", detail: "Gone" }));
  // The socket takes the request with it.
  await abandonPendingCommand();
  await vi.waitFor(() =>
    expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toMatchObject([
      { status: "unconfirmed", shown: { now: { prompt: "/side what is this?" } } },
    ]),
  );
  await expect.element(page.getByText("/side what is this?")).toBeVisible();
});

it.each([
  { step: "its upload", held: null },
  { step: "its fork", held: "thread.fork" },
  { step: "its permissions", held: "thread.runtime-mode.set" },
  { step: "its message", held: "message.dispatch" },
] as const)("a reload during $step brings a /side message back to send once", async ({ held }) => {
  const upload = Promise.withResolvers<void>();
  if (held !== null) upload.resolve();
  using _uploads = acceptAttachmentUploads(upload.promise);
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  let holding = true;
  await using draft = await renderSideChatDraft(
    `side-reload-${held?.replaceAll(".", "-") ?? "upload"}`,
    "approval-required",
    { acceptCommands: true, holdCommand: (command) => holding && command.type === held },
  );
  if (held !== null) {
    await vi.waitFor(() =>
      expect(dispatchedCommands().map((command) => command.type)).toContain(held),
    );
  }
  draft.store.setRuntimeMode(draft.threadRef, "full-access");
  const saved = await draft.reload(
    held === null ? () => upload.reject(new Error("The page is gone.")) : undefined,
  );
  holding = false;

  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(draft.threadRef)).toMatchObject({
    prompt: "/side what is this?",
    runtimeMode: "approval-required",
    interactionMode: "plan",
    activeProvider: "codex",
  });
  if (held === null) return;
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  const sent = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch" ? [command] : [],
    );
  await vi.waitFor(() => expect(sent()).toHaveLength(held === "message.dispatch" ? 2 : 1));
  const { commandId, messageId } = JSON.parse(saved!).state.draftsByThreadKey[
    scopedThreadKey(draft.threadRef)
  ].savedSends[0].deliveries[0];
  // The server answers a repeated command from its receipt, so these ids keep it to one run.
  for (const message of sent()) expect(message).toMatchObject({ commandId, messageId });
  if (held === "message.dispatch") expect(sent()[1]!.threadId).toBe(sent()[0]!.threadId);
  expect(sideChatCommands()).toContainEqual(
    expect.objectContaining({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" }),
  );
});

it("a /side message that got no answer goes out again as the same message", async () => {
  using _uploads = acceptAttachmentUploads();
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  await using draft = await renderSideChatDraft("side-unanswered", "full-access", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  const sent = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch" ? [command] : [],
    );
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  await abandonPendingCommand();
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?"),
  );
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() => expect(sent()).toHaveLength(2));
  const { threadId, commandId, messageId } = sent()[0]!;
  expect(sent()[1]).toMatchObject({ threadId, commandId, messageId });

  // Edited, it is another message, and leaves no empty side chat behind.
  await abandonPendingCommand();
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?"),
  );
  draft.store.setPrompt(draft.threadRef, "/side what is that?");
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() => expect(sent()).toHaveLength(3));
  expect(sent()[2]!.threadId).toBe(threadId);
  expect(sent()[2]!.commandId).not.toBe(commandId);
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.delete");
});

it.each([
  { where: "has", held: false },
  { where: "holds for approval", held: true },
])("a reload does not bring back a /side message its side chat $where", async ({ held }) => {
  using _uploads = acceptAttachmentUploads();
  const asked: unknown[] = [];
  using _messages = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
    (input: { readonly threadId: ThreadId }) => {
      asked.push(input.threadId);
      const message = dispatchedCommands().find((command) => command.type === "message.dispatch");
      const policyApproval = { sourceCommandId: message!.commandId };
      return Effect.succeed(
        held
          ? { runs: [], messages: [], turnItems: [{ type: "system_notice", policyApproval }] }
          : { runs: [{ userMessageId: message!.messageId }], messages: [], turnItems: [] },
      );
    },
  );
  await using draft = await renderSideChatDraft(`side-reload-arrived-${held}`, "full-access", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await draft.reload();
  const fork = dispatchedCommands().find((command) => command.type === "thread.fork");
  await vi.waitFor(() => expect(asked).toContain(fork!.targetThreadId));
  await vi.waitFor(() =>
    expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toEqual([]),
  );
  expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
});

it("a reload keeps both a /side message and what the user typed after it, as a new message", async () => {
  using _uploads = acceptAttachmentUploads();
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  let holding = true;
  await using draft = await renderSideChatDraft(
    "side-reload-typed",
    "full-access",
    {
      acceptCommands: true,
      holdCommand: (command) => holding && command.type === "message.dispatch",
    },
    undefined,
    (threadRef) =>
      useComposerDraftStore.getState().addRestoredMessage(threadRef, {
        approvalId: "held before",
        text: "/side what is this?",
        attachmentIds: [],
      }),
  );
  const sent = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch" ? [command] : [],
    );
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  await userEvent.click(page.getByTestId("composer-editor"));
  await insertText("Next draft");
  await vi.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft"));
  await draft.reload();
  holding = false;
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft\n\n/side what is this?"),
  );
  await expect.element(page.getByText("/side what is this?")).toBeVisible();
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  expect(
    useComposerDraftStore.getState().getComposerDraft(draft.threadRef)?.restoredMessages,
  ).toMatchObject([{ approvalId: "held before" }]);
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() => expect(sent()).toHaveLength(2));
  expect(sent()[1]!.commandId).not.toBe(sent()[0]!.commandId);
  expect(sent()[1]!.messageId).not.toBe(sent()[0]!.messageId);
});

it.each([{ page: "offline" }, { page: "without an answer" }])(
  "a reload $page brings a /side message back, and takes it away once it is known to have arrived",
  async ({ page: state }) => {
    using _uploads = acceptAttachmentUploads();
    const answer = Promise.withResolvers<void>();
    using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => {
      const message = dispatchedCommands().find((command) => command.type === "message.dispatch");
      return Effect.promise(() => answer.promise).pipe(
        Effect.as({ runs: [{ userMessageId: message!.messageId }], messages: [], turnItems: [] }),
      );
    });
    let offline = false;
    await using draft = await renderSideChatDraft(
      `side-reload-${state.replaceAll(" ", "-")}`,
      "full-access",
      {
        acceptCommands: true,
        holdCommand: (command) => command.type === "message.dispatch",
        openSession: (session) =>
          offline
            ? Effect.promise(() => answer.promise).pipe(Effect.as(session))
            : Effect.succeed(session),
      },
    );
    await vi.waitFor(() =>
      expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
    );
    await draft.reload(async () => {
      await rejectPendingCommand("The page is gone.");
      if (state !== "offline") return;
      offline = true;
      dropConnection(new ConnectionTransientError({ reason: "transport", detail: "Offline" }));
    });
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
    await vi.waitFor(
      () => expect(readComposerDraftPrompt(draft.threadRef)).toBe("/side what is this?"),
      7_000,
    );
    await expect.element(page.getByText("/side what is this?")).toBeVisible();
    answer.resolve();
    await vi.waitFor(
      () => expect(selectSavedSends(draft.threadRef)(useComposerDraftStore.getState())).toEqual([]),
      5_000,
    );
    await expect.element(page.getByText("/side what is this?")).not.toBeInTheDocument();
  },
);

/** Opens a page while another window, with its own memory, sends "/side why?" from the same thread. */
async function renderBesideSender(
  name: string,
  options: Parameters<typeof installFakeEnvironment>[1],
  /** A second message of the sender's. */
  other?: string,
  first = "/side why?",
) {
  const thread = threadWithHistory(name, 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const environment = installFakeEnvironment([thread], options);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const sender: typeof import("~/composerDraftStore") =
    // @ts-expect-error The query makes it a module of its own, with its own memory.
    await import("../composerDraftStore?window=sender");
  const settings = {
    runtimeMode: "full-access",
    interactionMode: "default",
    modelSelectionByProvider: {},
    activeProvider: null,
  } as const;
  const save = (key: string, prompt: string) => {
    const kind = prompt.startsWith("/side") ? "side-chat" : "thread";
    const delivery = {
      threadId: kind === "thread" ? thread.id : ThreadId.make(`${name}-${key}-side-chat`),
      forkCommandId: CommandId.make(`${name}-${key}-fork`),
      commandId: CommandId.make(`${name}-${key}-command`),
      messageId: MessageId.make(`${name}-${key}-message`),
    };
    sender.useComposerDraftStore.getState().setPrompt(threadRef, prompt);
    sender.useComposerDraftStore.getState().clearComposerContent(threadRef, {
      savedSend: { kind, deliveries: [delivery], settings },
    });
    return delivery;
  };
  const delivery = save("first", first);
  const senderPage = Promise.withResolvers<void>();
  const lock = `t3code:saved-send:${delivery.messageId}`;
  void navigator.locks.request(lock, { mode: "shared" }, () => senderPage.promise);
  const otherDelivery = other === undefined ? null : save("other", other);
  await useComposerDraftStore.persist.rehydrate();
  // Loading the module, a page also notes what it loaded; here, a write does.
  const elsewhere = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(`${name}-elsewhere`));
  useComposerDraftStore.getState().setPrompt(elsewhere, "typed in this window");
  window.dispatchEvent(new Event("beforeunload"));
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  const app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  return {
    threadRef,
    delivery,
    otherDelivery,
    lock,
    /** The sender's page ends before it learns what became of the message. */
    senderCloses: senderPage.resolve,
    senderSettles(options?: { readonly heard: boolean }) {
      sender.settleSavedSend(threadRef, delivery.messageId);
      if (options?.heard === false) return;
      window.dispatchEvent(new StorageEvent("storage", { key: COMPOSER_DRAFT_STORAGE_KEY }));
    },
    async [Symbol.asyncDispose]() {
      senderPage.resolve();
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

it.each([
  { kind: "side", text: "/side why?" },
  { kind: "ordinary", text: "And why?" },
])(
  "a second window shows a $kind message once the first no longer sends it, until that settles",
  async ({ kind, text }) => {
    const asked: unknown[] = [];
    using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, (input) => {
      asked.push(input);
      return Effect.succeed({ runs: [], messages: [], turnItems: [] });
    });
    await using beside = await renderBesideSender(
      `two-windows-${kind}`,
      { acceptCommands: true },
      undefined,
      text,
    );
    await vi.waitFor(async () =>
      expect((await navigator.locks.query()).pending?.map(({ name }) => name)).toContain(
        beside.lock,
      ),
    );
    expect(asked).toEqual([]);
    expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
    beside.senderCloses();
    await expect.element(page.getByText(text)).toBeVisible();
    beside.senderSettles();
    await expect.element(page.getByText(text)).not.toBeInTheDocument();
    expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
  },
);

it("two /side messages of one thread come back one after the other", async () => {
  const asked: unknown[] = [];
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, (input) => {
    asked.push(input);
    return Effect.succeed({ runs: [], messages: [], turnItems: [] });
  });
  await using beside = await renderBesideSender(
    "side-two-messages",
    { acceptCommands: true },
    "/side and how?",
  );
  await expect.element(page.getByText("/side and how?")).toBeVisible();
  beside.senderCloses();
  const sent = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  expect(readComposerDraftPrompt(beside.threadRef)).toBe("/side and how?");
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() => expect(readComposerDraftPrompt(beside.threadRef)).toBe("/side why?"));
  expect(sent()).toMatchObject([{ messageId: beside.otherDelivery!.messageId }]);
  // By itself, so it still goes as the message it was.
  expect(selectSavedSends(beside.threadRef)(useComposerDraftStore.getState())).toMatchObject([
    { deliveries: [beside.delivery], shown: { now: { prompt: "/side why?" } } },
  ]);
});

it("typing does not ask the server again about a message that waits", async () => {
  let asked = 0;
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => {
    asked += 1;
    return Effect.succeed({ runs: [], messages: [], turnItems: [] });
  });
  await using beside = await renderBesideSender(
    "side-typing",
    { acceptCommands: true },
    "/side and how?",
  );
  beside.senderCloses();
  await expect.element(page.getByText("/side and how?")).toBeVisible();
  const { setPrompt } = useComposerDraftStore.getState();
  // The first edit makes the shown one a new message; the other still waits.
  setPrompt(beside.threadRef, "/side and how? T");
  const waits = () => selectSavedSends(beside.threadRef)(useComposerDraftStore.getState());
  await vi.waitFor(() => expect(waits()).toMatchObject([{ deliveries: [beside.delivery] }]));
  await expect.element(page.getByText("/side and how? T")).toBeVisible();
  const before = asked;
  for (const typed of ["Ty", "Typ", "Typi"]) {
    setPrompt(beside.threadRef, `/side and how? ${typed}`);
    await expect.element(page.getByText(`/side and how? ${typed}`, { exact: true })).toBeVisible();
  }
  expect(asked).toBe(before);
  expect(waits()[0]!.shown).toBeUndefined();
  expect(readComposerDraftPrompt(beside.threadRef)).toBe("/side and how? Typi");
});

it("a second window never shows a /side message that settled before it could hear so", async () => {
  const asked: unknown[] = [];
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, (input) => {
    asked.push(input);
    return Effect.succeed({ runs: [], messages: [], turnItems: [] });
  });
  await using beside = await renderBesideSender("side-settled-unheard", { acceptCommands: true });
  beside.senderSettles({ heard: false });
  beside.senderCloses();
  await vi.waitFor(
    () => expect(selectSavedSends(beside.threadRef)(useComposerDraftStore.getState())).toEqual([]),
    5_000,
  );
  expect(asked).toEqual([]);
  expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
});

it("a failed /side message stays away when another window settled it meanwhile", async () => {
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  await using beside = await renderBesideSender("side-settled-meanwhile", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  beside.senderCloses();
  await expect.element(page.getByText("/side why?")).toBeVisible();
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  beside.senderSettles();
  await rejectPendingCommand("Not now.");
  const { sendInFlight } = draftSendState(scopedThreadKey(beside.threadRef));
  await vi.waitFor(() => expect(sendInFlight.current).toBe(false));
  await vi.waitFor(() =>
    expect(selectSavedSends(beside.threadRef)(useComposerDraftStore.getState())).toEqual([]),
  );
  expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
});

it("a /side message the server ran for another window is not sent as a new one", async () => {
  using _messages = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  );
  await using beside = await renderBesideSender("side-already-handled", {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  beside.senderCloses();
  await expect.element(page.getByText("/side why?")).toBeVisible();
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  const sent = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()).toMatchObject([
    { commandId: beside.delivery.commandId, messageId: beside.delivery.messageId },
  ]);
  const handled = new Error("Command was already handled for another thread.");
  handled.name = "OrchestratorCommandIdConflictError";
  await rejectPendingCommand("Failed to dispatch orchestration V2 command", handled);
  const { sendInFlight } = draftSendState(scopedThreadKey(beside.threadRef));
  await vi.waitFor(() => expect(sendInFlight.current).toBe(false));
  expect(readComposerDraftPrompt(beside.threadRef)).toBe("");
  expect(selectSavedSends(beside.threadRef)(useComposerDraftStore.getState())).toEqual([]);
  // The side chat made for the repeat stays empty.
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.delete", onlyIfUnused: true }),
    ),
  );
});

const sentMessages = () =>
  dispatchedCommands().flatMap((command) => (command.type === "message.dispatch" ? [command] : []));
/** A sent "Ordinary message", whose reply is held. */
const renderOrdinarySend = (name: string, options: { readonly image: boolean }) =>
  renderSideChatDraft(
    name,
    "approval-required",
    { acceptCommands: true, holdCommand: (command) => command.type === "message.dispatch" },
    undefined,
    undefined,
    { prompt: "Ordinary message", ...(options.image ? {} : { image: false }) },
  );
/** A server that started runs for these messages. */
const answerRuns = (messageIds: () => ReadonlyArray<string>) =>
  answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({
      runs: messageIds().map((userMessageId) => ({ userMessageId })),
      messages: [],
      turnItems: [],
    }),
  );
const savedSends = (threadRef: ScopedThreadRef) =>
  selectSavedSends(threadRef)(useComposerDraftStore.getState());

it.each([
  { step: "during its upload", image: true, uploads: false },
  { step: "after its upload", image: true, uploads: true },
  { step: "without an attachment", image: false, uploads: true },
])("a message comes back to send once after a reload $step", async ({ image, uploads }) => {
  const upload = Promise.withResolvers<void>();
  if (uploads) upload.resolve();
  using _uploads = acceptAttachmentUploads(upload.promise);
  using _runs = answerRuns(() => []);
  await using draft = await renderOrdinarySend(`reload-${image}-${uploads}`, { image });
  if (uploads) await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
  const [{ deliveries }] = savedSends(draft.threadRef) as [SavedSend];
  await draft.reload(uploads ? undefined : () => upload.reject(new Error("The page is gone.")));
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(draft.threadRef)).toMatchObject({
      prompt: "Ordinary message",
      runtimeMode: "approval-required",
      interactionMode: "plan",
      images: image ? [{ name: "shot.png" }] : [],
    }),
  );
  expect(savedSends(draft.threadRef)).toMatchObject([{ kind: "thread", deliveries }]);
  if (!uploads) return;
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));
  for (const { threadId, commandId, messageId } of sentMessages()) {
    expect({ threadId, commandId, messageId }).toEqual(deliveries[0]);
  }
});

it.each(["started a run", "steered a run", "waits for approval", "arrives late"])(
  "a message does not come back after a reload when it %s",
  async (how) => {
    using _uploads = acceptAttachmentUploads();
    using _records = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () => {
      const [sent] = sentMessages();
      return Effect.succeed({
        runs: how === "started a run" ? [{ userMessageId: sent!.messageId }] : [],
        messages: how === "steered a run" ? [{ id: sent!.messageId }] : [],
        turnItems:
          how === "waits for approval"
            ? [{ type: "system_notice", policyApproval: { sourceCommandId: sent!.commandId } }]
            : [],
      });
    });
    await using draft = await renderOrdinarySend(`arrived-${how.replaceAll(" ", "-")}`, {
      image: false,
    });
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
    await draft.reload();
    if (how === "arrives late") {
      await vi.waitFor(() => expect(savedSends(draft.threadRef)).toMatchObject([{ shown: {} }]));
      const { thread } = draft;
      const item = {
        ...thread.items[0]!,
        id: TurnItemId.make("late"),
        ordinal: thread.items.at(-1)!.ordinal + 1,
        messageId: sentMessages()[0]!.messageId,
      };
      await act(() => publishFakeThreads([{ ...thread, items: [...thread.items, item] }]));
    }
    await vi.waitFor(() => expect(savedSends(draft.threadRef)).toEqual([]));
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("");
  },
);

it("a reload keeps both a sent message and what the user typed after it", async () => {
  using _uploads = acceptAttachmentUploads();
  using _runs = answerRuns(() => []);
  await using draft = await renderOrdinarySend("reload-typed", { image: true });
  await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
  await userEvent.click(page.getByTestId("composer-editor"));
  await insertText("Next draft");
  await vi.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft"));
  await draft.reload();
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft\n\nOrdinary message"),
  );
});

it("a message whose failure the page reports beside a new draft does not come back too", async () => {
  using _uploads = acceptAttachmentUploads();
  using _runs = answerRuns(() => []);
  await using draft = await renderOrdinarySend("failed-beside-draft", { image: false });
  await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
  draft.store.setPrompt(draft.threadRef, "Next draft");
  await rejectPendingCommand("Not now.");
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await vi.waitFor(() => expect(savedSends(draft.threadRef)).toEqual([]));
  expect(readComposerDraftPrompt(draft.threadRef)).toBe("Next draft");
});

it("a message is one run through a database error, a rejection and a retry", async () => {
  using _uploads = acceptAttachmentUploads();
  using _runs = answerRuns(() => []);
  await using draft = await renderOrdinarySend("ordinary-retries", { image: false });
  await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
  const { commandId, messageId } = sentMessages()[0]!;
  const fail = (name: string) => {
    const answer = new Error("Not now.");
    answer.name = name;
    // As a send that first makes a worktree wraps it.
    const cause = new Error("Thread launch failed during dispatch-message.", { cause: answer });
    cause.name = "ThreadLaunchError";
    return rejectPendingCommand("Failed to dispatch orchestration V2 command", cause);
  };
  await fail("OrchestratorDispatchError");
  await vi.waitFor(() => expect(readComposerDraftPrompt(draft.threadRef)).toBe("Ordinary message"));
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));
  await fail("OrchestratorCommandPreviouslyRejectedError");
  await vi.waitFor(() => expect(sentMessages()).toHaveLength(3));
  expect(sentMessages()).toMatchObject([
    { commandId, messageId },
    { commandId, messageId },
    { commandId: `${commandId}~1`, messageId },
  ]);
});

it.each([{ typed: false }, { typed: true }])(
  "a failed answer to a plan comes back with its ids, typed text or not ($typed)",
  async ({ typed }) => {
    using _runs = answerRuns(() => []);
    const name = `plan-answer-${typed}`;
    const { id: threadId, runs } = threadWithHistory(name, 1);
    await using draft = await renderSideChatDraft(
      name,
      "full-access",
      { acceptCommands: true, holdCommand: (command) => command.type === "message.dispatch" },
      undefined,
      undefined,
      {
        prompt: "Keep it smaller",
        image: false,
        plans: [
          {
            id: PlanId.make(`${name}-plan`),
            threadId,
            runId: runs[0]!.id,
            nodeId: NodeId.make(`${name}-node`),
            kind: "proposed_plan",
            status: "active",
            markdown: "# Plan",
          },
        ],
      },
    );
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
    const { commandId, messageId } = sentMessages()[0]!;
    expect(savedSends(draft.threadRef)).toMatchObject([
      { deliveries: [{ commandId, messageId }], draft: { prompt: "Keep it smaller" } },
    ]);
    if (typed) draft.store.setPrompt(draft.threadRef, "Next draft");
    await abandonPendingCommand();
    // Its text once went without a word when another draft had the composer.
    await vi.waitFor(() =>
      expect(readComposerDraftPrompt(draft.threadRef)).toBe(
        typed ? "Next draft\n\nKeep it smaller" : "Keep it smaller",
      ),
    );
    expect(savedSends(draft.threadRef)).toMatchObject([
      { deliveries: [{ commandId, messageId }], shown: {} },
    ]);
  },
);

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies the Markdown selected in a thread pop-out", async () => {
  const thread = threadWithHistory("copy-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

function ObservedActivity({ threadId }: { threadId: ThreadId }) {
  const { activity } = useOperatorPresenceSnapshot(
    window,
    scopeThreadRef(ENVIRONMENT_ID, threadId),
    PROJECT_ID,
    "observer",
  );
  return <output aria-label={`${threadId} activity`}>{JSON.stringify(activity ?? null)}</output>;
}

it("reports what the user views to its own thread only", async () => {
  const history = threadWithHistory("viewed", 1);
  const { threadId, runId, startedAt, completedAt, updatedAt } = history.items[0]!;
  const thread: FakeThread = {
    ...history,
    items: [
      ...history.items,
      {
        id: TurnItemId.make("viewed-plan"),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt,
        completedAt,
        updatedAt,
        type: "proposed_plan",
        planId: PlanId.make("viewed-plan"),
        markdown: "# Fixture plan\n\nKeep the layout.",
        streaming: false,
      },
    ],
  };
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread, threadWithHistory("elsewhere", 1)]);
  using _linkedThread = answerRpc(WS_METHODS.peerLinksSubscribeThread, () => {
    const { data } = appAtomRegistry.get(environmentThreadDetails.stateAtom(ref));
    const projection = Option.getOrThrow(data);
    return Stream.concat(
      Stream.make(
        {
          kind: "snapshot",
          snapshotSequence: 1,
          projection: {
            ...projection,
            thread: { ...projection.thread, id: ThreadId.make("linked"), title: "Linked thread" },
          },
        },
        { kind: "synchronized" },
      ),
      Stream.never,
    );
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("viewed: question 0")).toBeVisible();
  await using observers = await render(
    <>
      <ObservedActivity threadId={thread.id} />
      <ObservedActivity threadId={ThreadId.make("elsewhere")} />
    </>,
    // Observes the app's document from outside its router.
    { router: false },
  );
  await userEvent.click(page.getByTestId("composer-editor"));

  const panel = useRightPanelStore.getState();
  const surface = "[data-right-panel-surface-content]";
  const views = [
    // The press also focuses the timeline around the plan, which must not replace it.
    { target: "[data-timeline-row-kind='proposed-plan'] h3", activity: { kind: "plan" } },
    { target: "[data-message-role='user']", activity: { kind: "history" } },
    {
      open: () =>
        panel.openLinkedThread(ref, {
          viaEnvironmentId: ENVIRONMENT_ID,
          environmentId: EnvironmentId.make("linked-environment"),
          threadId: ThreadId.make("linked"),
          label: "Linked",
          title: "Linked thread",
        }),
      target: `${surface} [data-message-role='user']`,
      activity: null,
    },
    { target: `${surface} [data-timeline-row-kind='proposed-plan'] h3`, activity: null },
  ];
  for (const { open, target, activity } of views) {
    if (open) await act(open);
    const element = await vi.waitFor(() => {
      const found = document.querySelector(target);
      expect(found).toBeVisible();
      return found!;
    });
    await userEvent.click(element);
    await act(() => {});
    expect(observers.getByLabelText("viewed activity")).toHaveTextContent(JSON.stringify(activity));
    expect(observers.getByLabelText("elsewhere activity")).toHaveTextContent("null");
  }
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [deletedPath] }));
  await router.load();
  const leftDeletedThread = new Promise<string>((resolve) => {
    const unsubscribe = router.history.subscribe(() => {
      if (router.history.location.pathname === deletedPath) return;
      unsubscribe();
      resolve(router.history.location.pathname);
    });
  });
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  expect(await leftDeletedThread).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${delegated.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it("a sent message keeps its prompt in the saved draft until its file finishes uploading", async () => {
  const thread = threadWithHistory("thread-56383", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  const files = new DataTransfer();
  files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(page.getByText("build.log").first()).toBeVisible();

  await userEvent.click(editor);
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Sending…").first()).toBeVisible();

  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  expect(readComposerDraftPrompt(threadRef)).toBe("");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(savedSends(threadRef)).toMatchObject([
    {
      status: "unconfirmed",
      draft: { prompt: expect.stringContaining("Summarise the slowest steps") },
    },
  ]);
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${alpha.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${beta.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});
