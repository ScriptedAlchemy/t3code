import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { Persistence } from "@t3tools/client-runtime/platform";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { it as effectIt } from "effect-rstest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as RpcClientError from "effect/rpc/RpcClientError";
import { describe, expect, it, rs } from "@rstest/core";

import { fakeTimers, render } from "../../../test/render";
import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore } from "../../composerDraftStore";
import { draftHistory, hostDraftHistory } from "../../composerDraftHistory";
import { isSentMessage } from "../../composerDraftVersions";
import {
  eraseRewindCopies,
  eraseThreadRewindCopies,
  hasRewindCopy,
  refreshRewindCopies,
  removeRewindCopy,
  type RewindCopy,
  rewindCopyErasures,
  saveRewindCopy,
  useRewindCopyStore,
} from "../../rewindCopies";
import { layerEnvironmentOwnedDataCleanup } from "../../connection/platform";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { putBackRewindCopy, rewindToMessage } from "./chatViewSend";
import { RewindCopyCards } from "./RewindCopyCard";
import { within } from "@testing-library/dom";
import type { ComposerDraftHistory } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import { installUiComposition } from "../../federation/uiComposition";

// Everything here is the browser's own storage. Only the server is stubbed.
const threadRef = {
  environmentId: EnvironmentId.make("rewind-environment"),
  threadId: ThreadId.make("rewind-thread"),
};
const otherRef = { ...threadRef, threadId: ThreadId.make("other-thread") };
const TEXT = "Check the build";
const CODEX = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
const store = () => useComposerDraftStore.getState();
const draft = () => store().getComposerDraft(threadRef);
const saveDrafts = () => window.dispatchEvent(new Event("beforeunload"));
/** The newest saved version of the draft, with what the shared record keeps beside it. */
const savedDraft = () => {
  const [version] = draftHistory().visibleDraftVersions(
    draftHistory().readDraftVersions(localStorage, isSentMessage),
    scopedThreadKey(threadRef),
  );
  const record = JSON.parse(
    localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? '{"state":{"draftsByThreadKey":{}}}',
  ).state.draftsByThreadKey[scopedThreadKey(threadRef)];
  return version || record ? { ...record, ...(version?.content as object) } : undefined;
};
/** The text of every version a user can still reach, newest first. */
const savedTexts = () =>
  draftHistory()
    .visibleDraftVersions(
      draftHistory().readDraftVersions(localStorage, isSentMessage),
      scopedThreadKey(threadRef),
    )
    .map(({ content }) => (content as { prompt: string }).prompt);
const copies = async () => {
  await refreshRewindCopies();
  return useRewindCopyStore.getState().copies;
};
/** Another tab: the same storage, and a draft store of its own that loads what is saved now. */
const openTab = () => {
  rs.resetModules();
  return import("../../composerDraftStore");
};
/** Another page's view of the copies. */
const openCopies = () => {
  rs.resetModules();
  return import("../../rewindCopies");
};
/** The page goes away without running anything, and opens again from what was saved. */
const reload = async () => {
  useRewindCopyStore.setState({ copies: [], inHand: new Set() });
  const saved = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  if (saved !== null) await useComposerDraftStore.persist.rehydrate();
  // A new page starts from what it loads. This store still has the old page's last write.
  useComposerDraftStore.setState({});
  saveDrafts();
};

const file = {
  type: "file" as const,
  id: ChatAttachmentId.make("sent-file"),
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
};
const image = { ...file, type: "image" as const, id: ChatAttachmentId.make("sent-image") };
const lostReply = AsyncResult.failure(
  Cause.fail(
    new RpcClientError.RpcClientError({
      reason: new RpcClientError.RpcClientDefect({ message: "Socket closed", cause: null }),
    }),
  ),
);

/** A page showing the thread, and the server's side of one rewind. */
function openPage() {
  const base = makeThreadProjectionFixture();
  const providerThreadId = ProviderThreadId.make("provider-thread");
  const at = (lastRunOrdinal: number, second: "completed" | "rolled_back", failure?: string) =>
    ({
      ...base,
      thread: {
        ...base.thread,
        activeProviderThreadId: providerThreadId,
        ...(failure && { rollbackFailure: { requestId: failure, message: "Failed for good" } }),
      },
      providerThreads: [{ id: providerThreadId, firstRunOrdinal: 1, lastRunOrdinal }],
      runs: [
        { id: RunId.make("run-1"), ordinal: 1, status: "completed" },
        { id: RunId.make("run-2"), ordinal: 2, status: second },
      ],
    }) as unknown as ReturnType<typeof makeThreadProjectionFixture>;
  const state = Atom.make({ data: Option.some(at(2, "completed")) });
  rs.spyOn(environmentThreadDetails, "stateAtom").mockReturnValue(state as never);
  rs.spyOn(environmentSession, "preparedConnectionValueAtom").mockReturnValue(
    Atom.make(Option.some({ httpBaseUrl: "http://localhost" })) as never,
  );
  const asked = Promise.withResolvers<string>();
  const reply = Promise.withResolvers<AsyncResult.AsyncResult<unknown, unknown>>();
  let requests = 0;
  return {
    requests: () => requests,
    asked: asked.promise,
    rewind: (attachments: ReadonlyArray<typeof file | typeof image> = []) =>
      rewindToMessage({
        message: {
          id: MessageId.make("message-2"),
          role: "user",
          runId: RunId.make("run-2"),
          streaming: false,
          createdAt: "2026-03-29T00:00:10.000Z",
          updatedAt: "2026-03-29T00:00:10.000Z",
          text: TEXT,
          attachments: [...attachments],
        },
        environmentId: threadRef.environmentId,
        routeThreadRef: threadRef,
        threadId: threadRef.threadId,
        turnCount: 1,
        restoreFiles: false,
        checkpoint: undefined,
        draftTarget: threadRef,
        composerHasPendingAttachments: false,
        createAssetUrl: async () =>
          AsyncResult.success({ relativeUrl: "data:text/plain,notes", expiresAt: 0 }) as never,
        revertThreadCheckpoint: async ({ input }) => {
          requests += 1;
          asked.resolve(input.commandId);
          return (await reply.promise) as never;
        },
      }),
    answer: (result: AsyncResult.AsyncResult<unknown, unknown>) => reply.resolve(result),
    confirm: () => {
      reply.resolve(AsyncResult.success(undefined));
      appAtomRegistry.set(state, { data: Option.some(at(1, "rolled_back")) });
    },
    failForGood: (commandId: string, second: "completed" | "rolled_back") => {
      reply.resolve(AsyncResult.success(undefined));
      appAtomRegistry.set(state, { data: Option.some(at(2, second, commandId)) });
    },
  };
}
const refused = AsyncResult.failure(Cause.fail(new Error("Refused")));
const putBack = async (copy: RewindCopy) =>
  putBackRewindCopy({ copy, draftTarget: threadRef, composerHasPendingAttachments: false });
/** Closes the page while its rewind waits, and returns the copy left behind. */
const closeWhileWaiting = async (attachments: ReadonlyArray<typeof file> = []) => {
  const page = openPage();
  void page.rewind(attachments);
  await page.asked;
  await reload();
  const [copy] = await copies();
  return copy!;
};

/** The browser's storage without drafts or copies, for one test. */
const emptyStorage = async (): Promise<AsyncDisposable> => {
  const empty = async () => {
    rs.restoreAllMocks();
    await eraseRewindCopies(() => true);
    // Loads first, so that a draft another tab saved goes too.
    await reload();
    for (const ref of [threadRef, otherRef]) store().clearDraftThread(ref, { erase: true });
    saveDrafts();
    expect(savedDraft()).toBeUndefined();
  };
  await empty();
  return { [Symbol.asyncDispose]: empty };
};

describe("while the page stays open", () => {
  it("saves the message with its files before it asks, and lets go once the draft is saved", async () => {
    await using _storage = await emptyStorage();
    const page = openPage();
    const rewound = page.rewind();
    const commandId = await page.asked;
    expect(await copies()).toMatchObject([{ commandId, ...threadRef, message: { text: TEXT } }]);
    page.confirm();
    expect(await rewound).toEqual({ error: null, prompt: TEXT });
    expect(savedDraft()).toMatchObject({ prompt: TEXT });
    await rs.waitFor(async () => expect(await copies()).toEqual([]));
  });

  it.each([
    ["the connection drops", lostReply],
    ["the app fails in an unknown way", AsyncResult.failure(Cause.die(new Error("Bug")))],
  ])("keeps the message when %s", async (_name, answer) => {
    await using _storage = await emptyStorage();
    const page = openPage();
    const rewound = page.rewind();
    await page.asked;
    page.answer(answer);
    expect((await rewound).error).not.toBeNull();
    expect(draft()?.prompt === TEXT || (await copies()).length === 1).toBe(true);
  });

  it("changes nothing when the server refuses, for that rewind only", async () => {
    await using _storage = await emptyStorage();
    const earlier = await closeWhileWaiting();
    store().setPrompt(threadRef, "Typed since");
    saveDrafts();
    const stored = { ...localStorage };
    const page = openPage();
    const rewound = page.rewind([file]);
    await page.asked;
    expect(await copies()).toHaveLength(2);
    page.answer(refused);
    expect(await rewound).toEqual({ error: "Refused" });
    expect({ ...localStorage }).toEqual(stored);
    expect(draft()?.prompt).toBe("Typed since");
    expect((await copies()).map(({ commandId }) => commandId)).toEqual([earlier.commandId]);
  });

  it.each([
    ["completed", 0],
    ["rolled_back", 1],
  ] as const)(
    "trusts a late failure only if the thread still has the message: %s",
    async (second, left) => {
      await using _storage = await emptyStorage();
      const page = openPage();
      const rewound = page.rewind();
      page.failForGood(await page.asked, second);
      expect(await rewound).toEqual({ error: "Failed for good" });
      expect(await copies()).toHaveLength(left);
    },
  );

  it("puts the message back when time runs out, and says so", async () => {
    await using _storage = await emptyStorage();
    {
      using _timers = fakeTimers();
      const page = openPage();
      const rewound = page.rewind();
      await page.asked;
      await rs.advanceTimersByTimeAsync(600_000);
      expect(await rewound).toEqual({
        error: "Timed out waiting for the thread to rewind.",
        prompt: TEXT,
      });
    }
    expect(savedDraft()?.prompt).toBe(TEXT);
    await rs.waitFor(async () => expect(await copies()).toEqual([]));
  });

  it("puts a message back once, however many of its rewinds left a copy", async () => {
    await using _storage = await emptyStorage();
    const copy = await closeWhileWaiting();
    const page = openPage();
    const rewound = page.rewind();
    await page.asked;
    page.confirm();
    expect(await rewound).toEqual({ error: null, prompt: TEXT });
    await rs.waitFor(async () => expect(await copies()).toHaveLength(1));
    await putBack(copy);
    expect(draft()?.prompt).toBe(TEXT);
    await rs.waitFor(async () => expect(await copies()).toEqual([]));
  });

  it("keeps an image or a file until that is saved too", async () => {
    await using _storage = await emptyStorage();
    const page = openPage();
    const rewound = page.rewind([image, file]);
    await page.asked;
    page.confirm();
    await rewound;
    const [{ id, name, mimeType, sizeBytes }] = draft()!.images as [never];
    expect(await copies()).toHaveLength(1);
    await store().appendPersistedAttachments(threadRef, draft()!.images, [
      { id, name, mimeType, sizeBytes, dataUrl: "data:text/plain;base64,bm90ZXM=" },
    ]);
    saveDrafts();
    expect(await copies()).toHaveLength(1);
    store().setFileUpload(threadRef, draft()!.files[0]!.id, threadRef.environmentId, "uploaded");
    saveDrafts();
    await rs.waitFor(async () => expect(await copies()).toEqual([]));
  });

  it("saves a comment added from a side panel while it waits", async () => {
    await using _storage = await emptyStorage();
    const page = openPage();
    void page.rewind();
    await page.asked;
    store().addReviewComment(
      threadRef,
      {
        id: "comment",
        sectionId: "diff",
        sectionTitle: "Diff",
        filePath: "a.ts",
        startIndex: 0,
        endIndex: 0,
        rangeLabel: "L1",
        text: "Please rename this",
        diff: "+x",
      },
      { insertAtCaret: false },
    );
    saveDrafts();
    await reload();
    expect(draft()?.reviewComments.map(({ text }) => text)).toEqual(["Please rename this"]);
    expect(await copies()).toHaveLength(1);
  });
});

describe("when no copy can be saved", () => {
  const failing = (error: DOMException) =>
    rs.spyOn(IDBObjectStore.prototype, "add").mockImplementation(() => {
      throw error;
    });
  it.each([
    ["has no room", new DOMException("Full", "QuotaExceededError"), "Free up disk space"],
    ["is not allowed", new DOMException("No", "SecurityError"), "Allow it to save site data"],
    ["is stuck", new DOMException("Odd", "UnknownError"), "Reload this page"],
  ])("does not start when storage %s, and says what helps", async (_name, error, help) => {
    await using _storage = await emptyStorage();
    failing(error);
    const page = openPage();
    const result = await page.rewind();
    expect(result.error).toContain("Nothing was rewound");
    expect(result.error).toContain(help);
    expect(result.prompt).toBeUndefined();
    expect(page.requests()).toBe(0);
    expect(draft()).toBeNull();
    expect(useRewindCopyStore.getState().inHand.size).toBe(0);
  });

  it("does not wait for storage that never answers, and keeps no late copy", async () => {
    await using _storage = await emptyStorage();
    let deaf: IDBTransaction | undefined;
    const listen = IDBTransaction.prototype.addEventListener;
    rs.spyOn(IDBTransaction.prototype, "addEventListener").mockImplementation(function (
      this: IDBTransaction,
      ...args: Parameters<typeof listen>
    ) {
      deaf ??= this;
      if (deaf !== this) listen.apply(this, args);
    });
    const page = openPage();
    {
      using _timers = fakeTimers();
      const rewound = page.rewind();
      await rs.waitFor(() => expect(deaf).toBeDefined());
      await rs.advanceTimersByTimeAsync(10_000);
      expect((await rewound).error).toContain("a copy of the message could not be saved");
    }
    expect(page.requests()).toBe(0);
    expect(await copies()).toEqual([]);
  });

  it("opens storage again when the user tries again on the same page", async () => {
    await using _storage = await emptyStorage();
    const copy = await closeWhileWaiting();
    await removeRewindCopy(copy.commandId);
    const page = await openCopies();
    rs.spyOn(IDBFactory.prototype, "open").mockImplementationOnce(() => {
      throw new DOMException("No", "SecurityError");
    });
    await expect(page.saveRewindCopy(copy, 0)).rejects.toThrow("No");
    await page.saveRewindCopy(copy, 0);
    expect(await copies()).toHaveLength(1);
  });

  it("does not ask when the transaction is aborted after its request succeeded", async () => {
    await using _storage = await emptyStorage();
    const add = IDBObjectStore.prototype.add;
    rs.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
      this: IDBObjectStore,
      value,
    ) {
      const request = add.call(this, value);
      request.addEventListener("success", () => this.transaction.abort());
      return request;
    });
    const page = openPage();
    expect((await page.rewind()).error).toContain("Nothing was rewound");
    expect(page.requests()).toBe(0);
  });
});

describe("after the page went away", () => {
  it("keeps the message with its file out of every draft until the user puts it back", async () => {
    await using _storage = await emptyStorage();
    store().setPrompt(threadRef, "Typed before");
    saveDrafts();
    const copy = await closeWhileWaiting([file]);
    const stored = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
    await using screen = await render(
      <>
        <RewindCopyCards threadRef={threadRef} onPutBack={async () => null} />
        <RewindCopyCards threadRef={otherRef} onPutBack={async () => null} />
      </>,
    );
    await expect.element(screen.getByText(TEXT)).toBeVisible();
    expect(within(screen.container).queryAllByText(TEXT)).toHaveLength(1);
    expect(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toBe(stored);

    // Sending, clearing and discarding a draft are not about this message.
    store().clearComposerContent(threadRef);
    saveDrafts();
    expect(await copies()).toHaveLength(1);

    expect((await putBack(copy)).prompt).toContain(TEXT);
    expect(await draft()!.files[0]!.file!.text()).toBe("notes");
    // A second click adds nothing.
    await putBack(copy);
    expect(draft()!.prompt.split(TEXT)).toHaveLength(2);
    expect(draft()!.files).toHaveLength(1);
  });

  it("does not come back when its thread was deleted while it was being saved", async () => {
    await using _storage = await emptyStorage();
    const copy = await closeWhileWaiting();
    const since = rewindCopyErasures();
    await eraseThreadRewindCopies(threadRef);
    await expect(saveRewindCopy(copy, since)).rejects.toThrow();
    expect(await copies()).toEqual([]);
    await saveRewindCopy(copy, rewindCopyErasures());
    expect(await copies()).toHaveLength(1);
  });

  it("gives a file back that a second reload emptied, and adds nothing else", async () => {
    await using _storage = await emptyStorage();
    const copy = await closeWhileWaiting([file]);
    await putBack(copy);
    // Its upload never finished, so only a row for it was saved, and the copy stayed.
    await reload();
    expect(draft()?.files.map((each) => each.file)).toEqual([null]);
    await putBack(copy);
    expect(await draft()!.files[0]!.file!.text()).toBe("notes");
    expect(draft()!.files).toHaveLength(1);
    expect(draft()!.prompt.split(TEXT)).toHaveLength(2);
    expect(savedTexts()).toHaveLength(1);
  });

  it("goes with its thread", async () => {
    await using _storage = await emptyStorage();
    await closeWhileWaiting();
    await eraseThreadRewindCopies(otherRef);
    expect(await copies()).toHaveLength(1);
    await eraseThreadRewindCopies(threadRef);
    expect(await copies()).toEqual([]);
  });

  effectIt.effect("goes with its environment, which can be used again", () =>
    Effect.gen(function* () {
      yield* Effect.acquireDisposable(Effect.promise(emptyStorage));
      const cleanup = yield* Persistence.EnvironmentOwnedDataCleanup;
      for (let use = 0; use < 2; use += 1) {
        yield* Effect.promise(() => closeWhileWaiting());
        expect(yield* Effect.promise(copies)).toHaveLength(1);
        yield* cleanup.clear(threadRef.environmentId);
        expect(yield* Effect.promise(copies)).toEqual([]);
      }
    }).pipe(Effect.provide(layerEnvironmentOwnedDataCleanup)),
  );
});

describe("with another tab on the same draft", () => {
  it("adds the message to no text, and puts it back as a version of its own", async () => {
    await using _storage = await emptyStorage();
    store().setPrompt(threadRef, "Typed here");
    saveDrafts();
    const otherTab = (await openTab()).useComposerDraftStore.getState();
    const page = openPage();
    const rewound = page.rewind();
    await page.asked;
    otherTab.setPrompt(threadRef, "Typed in the other tab");
    store().setPrompt(threadRef, "Typed here, and more");
    saveDrafts();
    page.confirm();
    // The composer has text, so the message waits on its card.
    expect(await rewound).toEqual({ error: null });
    expect(draft()?.prompt).toBe("Typed here, and more");
    const [copy] = await copies();
    expect((await putBack(copy!)).prompt).toBe(TEXT);
    expect(draft()?.prompt).toBe(TEXT);
    expect(savedTexts().toSorted()).toEqual(
      [TEXT, "Typed here, and more", "Typed in the other tab"].toSorted(),
    );
    await rs.waitFor(async () => expect(await copies()).toEqual([]));
  });

  it("writes one version when two tabs put the same message back", async () => {
    await using _storage = await emptyStorage();
    const copy = await closeWhileWaiting();
    await putBack(copy);
    expect(savedTexts()).toEqual([TEXT]);
    // The copy is still listed in the other tab, which shows other text by now.
    await saveRewindCopy(copy, rewindCopyErasures()).catch(() => undefined);
    store().setPrompt(threadRef, "Edited since");
    saveDrafts();
    await putBack(copy);
    expect(savedTexts()).toEqual(["Edited since"]);
  });

  it.each([
    ["put back", [TEXT]],
    ["discarded", []],
  ])(
    "writes nothing when the user %s the message elsewhere while this page slept",
    async (action, left) => {
      await using _storage = await emptyStorage();
      const page = openPage();
      const rewound = page.rewind();
      const commandId = await page.asked;
      if (action === "put back") {
        (await openTab()).useComposerDraftStore.getState().setPrompt(threadRef, TEXT);
        saveDrafts();
      }
      await removeRewindCopy(commandId as never);
      page.confirm();
      expect(await rewound).toEqual({ error: null });
      saveDrafts();
      expect(savedTexts()).toEqual(left);
      expect(await copies()).toEqual([]);
    },
  );

  it.each([
    ["model", { modelSelectionByProvider: { codex: CODEX }, activeProvider: "codex" }],
    ["plan mode", { interactionMode: "plan" }],
    ["limited access", { runtimeMode: "approval-required" }],
  ] as const)("keeps this tab's %s when another tab only typed and sent", async (_name, choice) => {
    await using _storage = await emptyStorage();
    store().setPrompt(otherRef, "x");
    saveDrafts();
    const other = (await openTab()).useComposerDraftStore.getState();
    if ("activeProvider" in choice) store().setModelSelection(threadRef, CODEX);
    if ("interactionMode" in choice) store().setInteractionMode(threadRef, "plan");
    if ("runtimeMode" in choice) store().setRuntimeMode(threadRef, "approval-required");
    saveDrafts();
    other.setPrompt(threadRef, "Sent there");
    saveDrafts();
    other.clearComposerContent(threadRef);
    saveDrafts();
    const page = openPage();
    const rewound = page.rewind();
    await page.asked;
    page.confirm();
    expect(await rewound).toEqual({ error: null, prompt: TEXT });
    expect(draft()).toMatchObject({ prompt: TEXT, ...choice });
  });

  it.each([
    ["picked a model", { modelSelectionByProvider: { codex: CODEX }, activeProvider: "codex" }],
    ["switched to plan mode", { interactionMode: "plan" }],
    ["limited its access", { runtimeMode: "approval-required" }],
  ] as const)(
    "returns the message when that tab only %s, and keeps the choice",
    async (_name, choice) => {
      await using _storage = await emptyStorage();
      // Once with no text, and once with text both tabs have.
      for (const before of ["", "Typed before"]) {
        store().setPrompt(otherRef, "x");
        store().setPrompt(threadRef, before);
        saveDrafts();
        const other = (await openTab()).useComposerDraftStore.getState();
        if ("activeProvider" in choice) other.setModelSelection(threadRef, CODEX);
        if ("interactionMode" in choice) other.setInteractionMode(threadRef, "plan");
        if ("runtimeMode" in choice) other.setRuntimeMode(threadRef, "approval-required");
        saveDrafts();
        expect(savedDraft()).toMatchObject(choice);
        const page = openPage();
        const rewound = page.rewind();
        await page.asked;
        page.confirm();
        // Beside text that is there already, the message waits on its card.
        const isEmpty = before === "";
        expect(await rewound).toEqual({ error: null, ...(isEmpty && { prompt: TEXT }) });
        const prompt = isEmpty ? TEXT : before;
        // A choice shows here after a reload. Until then this tab sends what it shows.
        expect(savedDraft()).toMatchObject({ prompt, ...choice });
        await reload();
        store().clearDraftThread(threadRef);
        saveDrafts();
      }
    },
  );

  it("returns the message after that tab sent its own, and keeps a choice made here", async () => {
    await using _storage = await emptyStorage();
    store().setPrompt(otherRef, "x");
    saveDrafts();
    const other = (await openTab()).useComposerDraftStore.getState();
    other.setInteractionMode(threadRef, "plan");
    other.setRuntimeMode(threadRef, "approval-required");
    other.setPrompt(threadRef, "Sent there");
    other.clearComposerContent(threadRef);
    saveDrafts();
    const page = openPage();
    const rewound = page.rewind();
    await page.asked;
    store().setRuntimeMode(threadRef, "full-access");
    page.confirm();
    expect(await rewound).toEqual({ error: null, prompt: TEXT });
    expect(savedDraft()).toMatchObject({
      prompt: TEXT,
      interactionMode: "plan",
      runtimeMode: "full-access",
    });
  });

  it("hears of a copy that another page saved or removed", async () => {
    await using _storage = await emptyStorage();
    const copy = await closeWhileWaiting();
    await removeRewindCopy(copy.commandId);
    const page = await openCopies();
    await using screen = await render(
      <RewindCopyCards threadRef={threadRef} onPutBack={async () => null} />,
    );
    await expect.element(screen.getByText(TEXT)).not.toBeAttached();
    await page.saveRewindCopy(copy, 0);
    await expect.element(screen.getByText(TEXT)).toBeVisible();
    await page.removeRewindCopy(copy.commandId);
    await expect.element(screen.getByText(TEXT)).not.toBeAttached();
  });

  it("shows a card for a rewind of another page, but not for its own", async () => {
    await using _storage = await emptyStorage();
    const page = openPage();
    void page.rewind();
    await page.asked;
    await using screen = await render(
      <RewindCopyCards threadRef={threadRef} onPutBack={async () => null} />,
    );
    await rs.waitFor(() => expect(useRewindCopyStore.getState().copies).toHaveLength(1));
    await expect.element(screen.getByText(TEXT)).not.toBeAttached();
    useRewindCopyStore.setState({ inHand: new Set() });
    await expect
      .element(screen.getByText("The rewind may still finish", { exact: false }))
      .toBeVisible();
  });
});

it("asks before it discards the message", async () => {
  await using _storage = await emptyStorage();
  await closeWhileWaiting();
  await using screen = await render(
    <RewindCopyCards threadRef={threadRef} onPutBack={async () => null} />,
  );
  await screen.getByRole("button", { name: "Discard" }).click();
  // Without the app's styles the dialog's layers overlap, so pointers and visibility say nothing.
  const dialog = await rs.waitFor(() => {
    const element = document.querySelector('[role="alertdialog"]');
    expect(element?.textContent).toContain("This may be the only copy");
    return element!;
  });
  expect(await copies()).toHaveLength(1);
  [...dialog.querySelectorAll("button")]
    .find((button) => button.textContent === "Discard")!
    .click();
  await rs.waitFor(async () => expect(await copies()).toEqual([]));
  await expect.element(screen.getByText(TEXT)).not.toBeAttached();
});

describe("with a plugin's draft history selected", () => {
  /** A plugin history that keeps copies in a database of its own, as one may have before. */
  const pluginHistory = (): ComposerDraftHistory => {
    let database: Promise<IDBDatabase> | undefined;
    const open = () =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const opening = indexedDB.open("plugin-rewind-copies", 1);
        opening.addEventListener("upgradeneeded", () =>
          opening.result.createObjectStore("copies", { keyPath: "commandId" }),
        );
        opening.addEventListener("success", () => resolve(opening.result));
        opening.addEventListener("error", () => reject(opening.error));
      });
    return {
      ...hostDraftHistory(),
      async inStore(mode, use) {
        const tx = (await (database ??= open())).transaction("copies", mode);
        const request = use(tx.objectStore("copies"));
        await new Promise<void>((resolve, reject) => {
          tx.addEventListener("complete", () => resolve());
          tx.addEventListener("abort", () => reject(tx.error));
        });
        return request?.result;
      },
    };
  };
  const select = (history: ComposerDraftHistory) => {
    const release: UiPluginRelease = {
      format: 1,
      pluginId: "example/drafts",
      releaseId: "v1",
      ...uiHostCompatibility,
      contributions: [{ kind: "composer.drafts", localId: "history", order: 0 }],
      artifacts: { web: { entry: "/plugins/drafts/mf-manifest.json", expose: "./ui" } },
    };
    const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
    registry.register(release, {
      uiPlugin: {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        target: "web",
        contributions: [{ kind: "composer.drafts", localId: "history", history }],
      },
    });
    return installUiComposition(registry);
  };
  const copyOf = (commandId: string): RewindCopy => ({
    commandId: CommandId.make(commandId),
    ...threadRef,
    message: { approvalId: `rewind:${commandId}`, text: TEXT, attachments: [] },
    files: [],
  });

  it("saves in the host's database, and still finds, uses and removes a copy the plugin kept", async () => {
    await using _storage = await emptyStorage();
    const plugin = pluginHistory();
    await plugin.inStore("readwrite", (store) => store.clear());
    await plugin.inStore("readwrite", (store) => store.add(copyOf("earlier")));
    using _selected = { [Symbol.dispose]: select(plugin) };
    expect(draftHistory()).not.toBe(hostDraftHistory());

    expect((await copies()).map(({ commandId }) => commandId)).toEqual(["earlier"]);
    await saveRewindCopy(copyOf("later"), rewindCopyErasures());
    const kept = async (history: ComposerDraftHistory) =>
      ((await history.inStore<RewindCopy[]>("readonly", (store) => store.getAll())) ?? []).map(
        ({ commandId }) => commandId,
      );
    expect(await kept(hostDraftHistory())).toEqual(["later"]);
    expect(await kept(plugin)).toEqual(["earlier"]);
    expect(await hasRewindCopy(CommandId.make("earlier"))).toBe(true);

    await removeRewindCopy(CommandId.make("earlier"));
    expect(await kept(plugin)).toEqual([]);
    await eraseThreadRewindCopies(threadRef);
    expect(await copies()).toEqual([]);
  });
});
