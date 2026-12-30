import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { createModelSelection } from "@t3tools/shared/model";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

import { DraftId, type SavedSend } from "./composerDraftStore";
import type { SavedDraftVersion } from "./composerDraftSync";
import { createMemoryStorage } from "./lib/storage";

// Real draft stores share one storage, as the tabs of a browser do. Whether a message arrived is for
// savedSends.ts to find out; here a test says so.
type Tab = typeof import("./composerDraftStore");
const here = EnvironmentId.make("here");
const threadRef = scopeThreadRef(here, ThreadId.make("thread"));
const key = scopedThreadKey(threadRef);
const draftId = DraftId.make("new-thread");
const newThread = scopeThreadRef(here, ThreadId.make("new"));
const project = (machine: EnvironmentId) => scopeProjectRef(machine, ProjectId.make("project"));

let storage: ReturnType<typeof createMemoryStorage>;
beforeEach(() => {
  storage = createMemoryStorage();
  rs.stubGlobal("localStorage", storage);
  rs.stubGlobal("window", new EventTarget());
  rs.useFakeTimers();
});
afterEach(() => {
  rs.useRealTimers();
  rs.unstubAllGlobals();
  rs.resetModules();
});

const openTab = async (session = createMemoryStorage()): Promise<Tab> => {
  rs.resetModules();
  rs.stubGlobal("sessionStorage", session);
  return import("./composerDraftStore");
};
const store = (tab: Tab) => tab.useComposerDraftStore.getState();
const text = (tab: Tab, target: typeof threadRef | DraftId = threadRef) =>
  store(tab).getComposerDraft(target)?.prompt ?? "";
const sends = (tab: Tab, target: typeof threadRef | DraftId = threadRef) =>
  tab.selectSavedSends(target)(store(tab));
const save = () => rs.advanceTimersByTimeAsync(300);
/** Every open tab learns what the others wrote. */
const hear = () => window.dispatchEvent(Object.assign(new Event("storage"), { key: null }));

const deliver = (id: string, thread = threadRef.threadId) => ({
  threadId: thread,
  commandId: CommandId.make(`${id}-command`),
  messageId: MessageId.make(id),
});
const codex = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
const send = (
  tab: Tab,
  id: string,
  options: { mode?: RuntimeMode; target?: typeof threadRef | DraftId } = {},
) =>
  store(tab).clearComposerContent(options.target ?? threadRef, {
    savedSend: {
      kind: options.target === draftId ? "new-threads" : "thread",
      deliveries: [deliver(id, options.target === draftId ? newThread.threadId : undefined)],
      settings: {
        runtimeMode: options.mode ?? "full-access",
        interactionMode: "plan",
        modelSelectionByProvider: { [codex.instanceId]: codex },
        activeProvider: codex.instanceId,
      },
    },
  });
const storedVersions = (): ReadonlyArray<SavedDraftVersion> =>
  Array.from({ length: storage.length }, (_, index) => storage.key(index)!)
    .filter((each) => each.startsWith("t3code:composer-draft:v1:"))
    .map((each) => JSON.parse(storage.getItem(each) as string));
/** What the card of the tab that opened last offers. */
const offered = async () =>
  (await import("./composerDraftSync")).useDraftVersionStore.getState().offered[key];
/** As with a menu open, when nothing may change under the user. */
const setInUse = (isInUse: boolean) =>
  rs.stubGlobal("document", { querySelector: () => (isInUse ? {} : null) });
const id = (name: string) => MessageId.make(name);
const startDraft = (tab: Tab) =>
  store(tab).setProjectDraftThreadId(project(here), draftId, { threadId: newThread.threadId });
/** What a page that opens now can still show, once it knows that nothing arrived. */
const reachable = async () => {
  const tab = await openTab();
  const { useDraftVersionStore } = await import("./composerDraftSync");
  const targets = [threadRef, draftId, newThread];
  const found: string[] = [];
  const messages = Object.values(store(tab).savedSendsByThreadKey).flat();
  for (const each of messages) tab.returnSavedSend(tab.savedSendId(each));
  for (const target of targets) {
    for (;;) {
      const shown = text(tab, target);
      if (shown) found.push(shown);
      const draftKey = tab.composerTargetKey(target);
      if (shown) store(tab).setPrompt(target, "");
      tab.draftSync.sync();
      const other = useDraftVersionStore.getState().offered[draftKey];
      if (!other) break;
      tab.draftSync.showOther(draftKey, other.id);
    }
  }
  return found.toSorted();
};

describe("a page that dies after any single write to the browser's storage", () => {
  type Step = (tab: Tab) => unknown;
  const type =
    (words: string, target: typeof threadRef | DraftId = threadRef): Step =>
    (tab) => {
      store(tab).setPrompt(target, words);
      return save();
    };
  const sent = (target: typeof threadRef | DraftId = threadRef): ReadonlyArray<Step> => [
    startDraft,
    type("Message", target),
    (tab) => send(tab, "message", { target }),
  ];
  const back: Step = (tab) => tab.returnSavedSend(id("message"));
  it.each<[string, ReadonlyArray<Step>, Step, ReadonlyArray<ReadonlyArray<string>>]>([
    ["Send", [type("Message")], (tab) => send(tab, "message"), [["Message"]]],
    [
      "Send, less than the save delay after the last key",
      [type("Mess"), (tab) => store(tab).setPrompt(threadRef, "Message")],
      (tab) => send(tab, "message"),
      [["Mess"], ["Message"]],
    ],
    ["typing on", sent(), type("Next"), [["Message"], ["Message", "Next"]]],
    [
      "a new command id",
      [...sent(), type("Next")],
      (tab) =>
        tab.redirectSavedSend(id("message"), [
          { ...deliver("message"), commandId: CommandId.make("message-command~1") },
        ]),
      [["Message", "Next"]],
    ],
    [
      "a pick",
      sent(),
      (tab) => store(tab).setRuntimeMode(threadRef, "approval-required"),
      [["Message"]],
    ],
    ["coming back", sent(), back, [["Message"]]],
    ["an edit", [...sent(), back], type("Message, edited"), [["Message"], ["Message, edited"]]],
    [
      "an edit saved together with another thread's draft",
      [type("Other", newThread), ...sent().slice(1), back],
      (tab) => {
        store(tab).setPrompt(threadRef, "Message, edited");
        store(tab).setPrompt(newThread, "Other, edited");
        return save();
      },
      [
        ["Message", "Other"],
        ["Message", "Other, edited"],
        ["Message, edited", "Other, edited"],
      ],
    ],
    ["sending it again", [...sent(), back], (tab) => send(tab, "message"), [["Message"]]],
    [
      "sending an edited one",
      [...sent(), back, (tab) => store(tab).setPrompt(threadRef, "Message, edited")],
      (tab) => send(tab, "edited"),
      [["Message"], ["Message, edited"]],
    ],
    [
      "using it from the card",
      [...sent(), type("Next"), back],
      async (tab) => {
        const { useDraftVersionStore } = await import("./composerDraftSync");
        const [version] = Object.values(useDraftVersionStore.getState().offered);
        expect(tab.draftSync.showOther(key, version!.id)).toBeNull();
      },
      [["Message", "Next"]],
    ],
    [
      "its draft becoming the thread",
      [...sent(draftId), type("Next", draftId)],
      (tab) => {
        store(tab).markDraftThreadPromoting(draftId, newThread);
        store(tab).finalizePromotedDraftThread(draftId);
        return save();
      },
      // Typed text moves in two writes, so a crash between them can leave it twice.
      [
        ["Message", "Next"],
        ["Message", "Next", "Next"],
      ],
    ],
    [
      "its draft moving to another machine",
      [...sent(draftId), back],
      (tab) => {
        store(tab).setDraftThreadContext(draftId, {
          projectRef: project(EnvironmentId.make("elsewhere")),
        });
        return save();
      },
      [["Message"]],
    ],
  ])("has the message once: %s", async (_name, before, step, allowed) => {
    const tab = await openTab();
    for (const each of before) await each(tab);
    await save();
    const copies: Array<ReadonlyArray<readonly [string, string]>> = [];
    const copy = () => {
      const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)!);
      copies.push(keys.map((each) => [each, storage.getItem(each) as string]));
    };
    copy();
    for (const method of ["setItem", "removeItem"] as const) {
      const write = storage[method] as (...input: string[]) => void;
      rs.spyOn(storage, method).mockImplementation((...input: string[]) => {
        write(...input);
        copy();
      });
    }
    await step(tab);
    rs.restoreAllMocks();
    for (const entries of copies) {
      storage = createMemoryStorage();
      for (const [name, value] of entries) storage.setItem(name, value);
      rs.stubGlobal("localStorage", storage);
      // A page of the app before this waits with these, instead of offering them at once.
      expect(storedVersions().filter(({ content, sending }) => content.sent && !sending)).toEqual(
        [],
      );
      expect(allowed).toContainEqual(await reachable());
    }
  });
});

describe("what a message was sent with", () => {
  const twoTabs = async (mode: RuntimeMode = "full-access") => {
    const a = await openTab();
    store(a).setPrompt(threadRef, "Message");
    send(a, "message", { mode });
    const b = await openTab();
    return { a, b };
  };
  const shownMode = (tab: Tab, server: RuntimeMode) =>
    tab.shownSendSettings(store(tab), threadRef, server)?.runtimeMode;

  it("stays with it on the card, and is never shown with more permission than the draft has now", async () => {
    const tab = await openTab();
    store(tab).setPrompt(threadRef, "Message");
    send(tab, "message");
    store(tab).setPrompt(threadRef, "Next");
    tab.returnSavedSend(id("message"));
    store(tab).setRuntimeMode(threadRef, "approval-required");
    store(tab).setInteractionMode(threadRef, "default");
    const version = (await offered())!;
    expect(version.content.sent).toMatchObject({
      runtimeMode: "full-access",
      interactionMode: "plan",
    });
    expect(tab.draftSync.showOther(key, version.id)).toBeNull();
    expect(text(tab)).toBe("Message");
    expect(shownMode(tab, "full-access")).toBe("approval-required");
  });

  it("follows a pick in another window, and picking back counts there too", async () => {
    const { a, b } = await twoTabs("auto");
    for (const tab of [a, b]) tab.returnSavedSend(id("message"));
    store(b).setRuntimeMode(threadRef, "approval-required");
    hear();
    expect(sends(a)[0]?.draft.runtimeMode).toBe("approval-required");
    store(a).setRuntimeMode(threadRef, "auto");
    hear();
    expect(sends(b)[0]?.draft.runtimeMode).toBe("auto");
  });

  it("ends a window's own exception once another window picks", async () => {
    const { a, b } = await twoTabs("approval-required");
    for (const tab of [a, b]) tab.returnSavedSend(id("message"));
    store(a).setRuntimeMode(threadRef, "full-access", "approval-required");
    hear();
    expect(shownMode(a, "approval-required")).toBe("full-access");
    store(b).setRuntimeMode(threadRef, "auto-accept-edits", "approval-required");
    hear();
    expect(shownMode(a, "approval-required")).toBe("approval-required");
  });

  it("only gets narrower by picks while nobody sees it", async () => {
    const { a } = await twoTabs("approval-required");
    store(a).setRuntimeMode(threadRef, "full-access");
    expect(sends(a)[0]?.draft.runtimeMode).toBe("approval-required");
  });

  it("keeps the narrower permission when two windows change it at the same moment", async () => {
    const { a, b } = await twoTabs();
    b.draftSync.sync();
    // Each reads before the other writes.
    const stale = Array.from({ length: storage.length }, (_, index) => storage.key(index)!);
    store(b).setRuntimeMode(threadRef, "approval-required");
    const keys = rs.spyOn(storage, "key").mockImplementation((index) => stale[index] ?? null);
    const read = rs.spyOn(storage, "length", "get").mockReturnValue(stale.length);
    rs.advanceTimersByTime(10);
    const next = { ...deliver("message"), commandId: CommandId.make("message-command~1") };
    a.redirectSavedSend(id("message"), [next]);
    keys.mockRestore();
    read.mockRestore();
    hear();
    for (const tab of [a, b, await openTab()])
      expect(sends(tab)).toMatchObject([
        { deliveries: [{ messageId: "message" }], draft: { runtimeMode: "approval-required" } },
      ]);
    // Each saved it, and an edit takes the place of both.
    a.returnSavedSend(id("message"));
    store(a).setPrompt(threadRef, "Message, edited");
    await save();
    expect(await reachable()).toEqual(["Message, edited"]);
  });

  it("keeps the pending send when another tab takes any space freed during a save", async () => {
    const tab = await openTab();
    const prompt = "x".repeat(2_000);
    store(tab).setPrompt(threadRef, prompt);
    send(tab, "message");

    const setItem = storage.setItem;
    rs.spyOn(storage, "setItem").mockImplementation((name, value) => {
      if (name.length + value.length > 1_000) throw new DOMException("full", "QuotaExceededError");
      setItem(name, value);
    });
    const next = { ...deliver("message"), commandId: CommandId.make("message-command~1") };
    tab.redirectSavedSend(id("message"), [next]);
    expect(sends(tab)).toMatchObject([{ deliveries: [next] }]);
    const reopened = await openTab();
    expect(sends(reopened)).toMatchObject([{ deliveries: [deliver("message")] }]);
    reopened.returnSavedSend(id("message"));
    expect(text(reopened)).toBe(prompt);
  });

  it("keeps what another window changed that this one has not heard of", async () => {
    const { a, b } = await twoTabs();
    const next = { ...deliver("message"), commandId: CommandId.make("message-command~1") };
    b.redirectSavedSend(id("message"), [next]);
    store(a).setRuntimeMode(threadRef, "auto-accept-edits");
    b.redirectSavedSend(id("message"), [deliver("message")]);
    expect(sends(b)[0]?.draft.runtimeMode).toBe("auto-accept-edits");
    store(b).setRuntimeMode(threadRef, "approval-required");
    a.redirectSavedSend(id("message"), [next]);
    for (const tab of [a, await openTab()])
      expect(sends(tab)).toMatchObject([
        { deliveries: [next], draft: { runtimeMode: "approval-required" } },
      ]);
  });

  it("is still the message shown here after a pick in another window", async () => {
    const { a, b } = await twoTabs();
    for (const tab of [a, b]) tab.returnSavedSend(id("message"));
    store(b).setRuntimeMode(threadRef, "approval-required");
    setInUse(true);
    expect(a.isComposerDraftCurrent(threadRef)).toBe(true);
    expect(sends(a)).toMatchObject([{ shown: {} }]);
  });

  const leaves: ReadonlyArray<readonly [string, (tab: Tab) => unknown]> = [
    ["deleted", (tab) => store(tab).setPrompt(threadRef, "")],
    ["edited", (tab) => store(tab).setPrompt(threadRef, "Message, edited")],
    ["settled", (tab) => tab.settleSavedSend(id("message"))],
    ["sent again", (tab) => send(tab, "message")],
  ];
  it.each(leaves)("leaves the thread its own picks once it is %s", async (_how, leave) => {
    const tab = await openTab();
    store(tab).setRuntimeMode(threadRef, "auto");
    store(tab).setPrompt(threadRef, "Message");
    send(tab, "message", { mode: "approval-required" });
    tab.returnSavedSend(id("message"));
    expect(store(tab).getComposerDraft(threadRef)).toMatchObject({ runtimeMode: "auto" });
    await leave(tab);
    await save();
    expect(tab.shownSendSettings(store(tab), threadRef)).toBeNull();
    expect(store(tab).getComposerDraft(threadRef)).toMatchObject({
      runtimeMode: "auto",
      interactionMode: null,
    });
  });
});

describe("a message that came back", () => {
  it("restores an image-only send that failed before the image was encoded", async () => {
    const tab = await openTab();
    const file = new File(["x"], "x.png", { type: "image/png" });
    store(tab).addImage(threadRef, {
      type: "image",
      id: "x",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: "blob:x",
      file,
    });
    send(tab, "message");
    expect(sends(tab)[0]?.status).toBe("sending");
    tab.returnSavedSend(id("message"));
    expect(store(tab).getComposerDraft(threadRef)?.images[0]?.file).toBe(file);
  });

  const returned = async () => {
    const tab = await openTab();
    store(tab).setPrompt(threadRef, "Message");
    send(tab, "message");
    tab.returnSavedSend(id("message"));
    expect(sends(tab)).toMatchObject([{ status: "returned", shown: {} }]);
    return tab;
  };

  it("is another message when the same words are typed again, which stay when the first arrives", async () => {
    const tab = await returned();
    store(tab).setPrompt(threadRef, "Message!");
    store(tab).setPrompt(threadRef, "Message");
    expect(sends(tab)).toEqual([]);
    await save();
    const other = await openTab();
    expect(sends(other)).toEqual([]);
    other.settleSavedSend(id("message"));
    hear();
    expect(text(tab)).toBe("Message");
    expect(await reachable()).toEqual(["Message"]);
  });

  it("is not saved again by a pick once another window settled it", async () => {
    const a = await returned();
    const b = await openTab();
    b.settleSavedSend(id("message"));
    setInUse(true);
    hear();
    expect(sends(a)).toMatchObject([{ shown: {} }]);
    store(a).setRuntimeMode(threadRef, "approval-required");
    expect(storedVersions()).toEqual([]);
    setInUse(false);
    hear();
    expect([text(a), sends(a)]).toEqual(["", []]);
  });

  it("leaves the composer at once when it proves to have arrived, and comes back only between two keys", async () => {
    const tab = await returned();
    setInUse(true);
    tab.settleSavedSend(id("message"));
    expect(text(tab)).toBe("");
    send(tab, "message");
    store(tab).setPrompt(threadRef, "Second");
    send(tab, "second");
    tab.returnSavedSend(id("second"));
    expect(text(tab)).toBe("");
    setInUse(false);
    await rs.advanceTimersByTimeAsync(500);
    expect(text(tab)).toBe("Second");
  });

  it.each<[string, (tab: Tab) => unknown, ReadonlyArray<string>]>([
    ["an edit", () => {}, ["Message, edited"]],
    ["clearing", (tab) => store(tab).setPrompt(threadRef, ""), []],
    ["sending an edit", (tab) => send(tab, "edited"), ["Message, edited"]],
  ])("stays when another window sends it before %s here is saved", async (_what, act, kept) => {
    const [a, b] = [await returned(), await openTab()];
    b.returnSavedSend(id("message"));
    store(a).setPrompt(threadRef, "Message, edited");
    send(b, "message");
    await act(a);
    // Removing another draft settles only what went with it.
    store(a).clearDraftThread(newThread);
    await save();
    b.returnFailedSend(id("message"));
    expect(text(b)).toBe("Message");
    hear();
    expect(sends(a)).toContainEqual(expect.objectContaining({ status: "unconfirmed" }));
    expect(await reachable()).toEqual(["Message", ...kept]);
  });

  const shownInTwo = async () => {
    const [a, b] = [await returned(), await openTab()];
    b.returnSavedSend(id("message"));
    return { a, b };
  };
  const edit = (tab: Tab) => store(tab).setPrompt(threadRef, "Message, edited");

  describe.each<[string, (sendAgain: () => void, b: Tab) => unknown]>([
    ["before the send, and saved after it", (sendAgain, b) => (edit(b), sendAgain())],
    ["before the other window heard of the send", (sendAgain, b) => (sendAgain(), edit(b))],
    ["after it heard of the send", (sendAgain, b) => (sendAgain(), hear(), edit(b))],
  ])("sent again in one window and edited in another, %s,", (_when, act) => {
    it.each<[string, string, (a: Tab) => unknown, ReadonlyArray<string>]>([
      ["arrives", "", (a) => a.settleSavedSend(id("message")), []],
      ["fails", "", (a) => a.returnFailedSend(id("message")), ["Message"]],
      ["fails", "Next", (a) => a.returnFailedSend(id("message")), ["Message", "Next"]],
      ["loses its window", "", () => {}, ["Message"]],
    ])("%s beside the new draft '%s'", async (_how, next, end, kept) => {
      const { a, b } = await shownInTwo();
      await act(() => send(a, "message"), b);
      if (next) store(a).setPrompt(threadRef, next);
      await save();
      hear();
      expect(text(b)).toBe("Message, edited");
      end(a);
      await save();
      hear();
      expect(await reachable()).toEqual([...kept, "Message, edited"].toSorted());
    });
  });

  it("leaves the other windows while one sends it again, and comes back with its attachments", async () => {
    const { a, b } = await shownInTwo();
    const file = new File(["x"], "x.png", { type: "image/png" });
    // Not encoded yet, so only this window has it.
    b.useComposerDraftStore.setState((state) => {
      const draft = state.draftsByThreadKey[key]!;
      const image = { type: "image", id: "x", name: "x.png", mimeType: "image/png", sizeBytes: 1 };
      const images = [{ ...image, previewUrl: "blob:x", file }] as typeof draft.images;
      const [shown] = state.savedSendsByThreadKey[key]!;
      return {
        draftsByThreadKey: { [key]: { ...draft, images } },
        savedSendsByThreadKey: { [key]: [{ ...shown!, draft: { ...shown!.draft, images } }] },
      };
    });
    send(a, "message", { mode: "approval-required" });
    hear();
    expect([text(b), sends(b)]).toMatchObject(["", [{ status: "unconfirmed" }]]);
    expect(sends(b)[0]!.shown).toBeUndefined();
    b.returnSavedSend(id("message"));
    expect(store(b).getComposerDraft(threadRef)).toMatchObject({
      prompt: "Message",
      images: [{ id: "x", file }],
    });
    expect(b.shownSendSettings(store(b), threadRef, "full-access")?.runtimeMode).toBe(
      "approval-required",
    );
  });

  it("leaves the card of the other windows while one sends it again", async () => {
    const a = await returned();
    const b = await openTab();
    store(b).setPrompt(threadRef, "Next");
    b.returnSavedSend(id("message"));
    const version = (await offered())!;
    expect(version.content.prompt).toBe("Message");
    send(a, "message");
    // Used before this window heard of the send.
    b.draftSync.showOther(key, version.id);
    expect([text(b), await offered()]).toEqual(["Next", undefined]);
  });

  it("stays while a menu is open there, cannot be sent, and an edit leaves the one on its way", async () => {
    const { a, b } = await shownInTwo();
    setInUse(true);
    send(a, "message");
    hear();
    expect(text(b)).toBe("Message");
    expect(b.isComposerDraftCurrent(threadRef)).toBe(false);
    expect(text(b)).toBe("");
    b.returnSavedSend(id("message"), true);
    a.returnFailedSend(id("message"));
    send(a, "message");
    hear();
    edit(b);
    await save();
    a.returnFailedSend(id("message"));
    expect(await reachable()).toEqual(["Message", "Message, edited"]);
  });

  it("is not found beside an edit that is not saved yet, also after a pick elsewhere", async () => {
    const { a, b } = await shownInTwo();
    edit(b);
    hear();
    expect(sends(b)).toEqual([]);
    store(a).setRuntimeMode(threadRef, "approval-required");
    await save();
    expect(await reachable()).toEqual(["Message, edited"]);
  });

  it("stays hidden where its send failed while another window sends it", async () => {
    const { a, b } = await shownInTwo();
    send(a, "message");
    // Each read storage before the other wrote.
    const stale = rs.spyOn(b.draftSync, "sync").mockReturnValue(null);
    send(b, "message");
    stale.mockRestore();
    hear();
    expect(sends(a)).toMatchObject([{ status: "unconfirmed" }]);
    a.returnFailedSend(id("message"));
    expect([text(a), sends(a)]).toMatchObject(["", [{ status: "unconfirmed" }]]);
    b.returnFailedSend(id("message"));
    expect(text(b)).toBe("Message");
  });

  it("comes back to its composer after a reload, not another text from the card", async () => {
    const session = createMemoryStorage();
    const before = await openTab(session);
    store(before).setPrompt(threadRef, "Other");
    await save();
    expect(before.draftSync.startOwn(key, "own", false)).toBeNull();
    store(before).setPrompt(threadRef, "Message");
    send(before, "message");
    before.returnSavedSend(id("message"));
    const tab = await openTab(session);
    expect(text(tab)).toBe("");
    tab.returnSavedSend(id("message"));
    expect(text(tab)).toBe("Message");
    expect((await offered())?.content.prompt).toBe("Other");
  });

  it("is no message any more once its draft moves to another machine", async () => {
    const tab = await openTab();
    startDraft(tab);
    store(tab).setPrompt(draftId, "Message");
    send(tab, "message", { target: draftId });
    tab.returnSavedSend(id("message"));
    store(tab).setDraftThreadContext(draftId, {
      projectRef: project(EnvironmentId.make("elsewhere")),
    });
    expect([text(tab, draftId), sends(tab, draftId)]).toEqual(["Message", []]);
  });

  it("moves with its draft to the thread it started", async () => {
    const tab = await openTab();
    startDraft(tab);
    store(tab).setPrompt(draftId, "Message");
    send(tab, "message", { target: draftId });
    store(tab).markDraftThreadPromoting(draftId, newThread);
    store(tab).finalizePromotedDraftThread(draftId);
    for (const each of [tab, await openTab()])
      expect(sends(each, newThread)).toMatchObject([{ kind: "thread" }]);
  });

  it.each(["message", "another"])("goes out once when it is sent as %s", async (name) => {
    const tab = await returned();
    send(tab, name);
    expect(sends(tab)).toMatchObject([{ status: "sending", deliveries: [{ messageId: name }] }]);
    expect(storedVersions()).toHaveLength(1);
  });

  it("is not found again beside the edit of it by a page that opens before it is removed", async () => {
    const tab = await returned();
    const remove = rs.spyOn(storage, "removeItem").mockImplementation(() => {});
    store(tab).setPrompt(threadRef, "Message, edited");
    await save();
    remove.mockRestore();
    expect(storedVersions()).toHaveLength(2);
    expect(sends(await openTab())).toEqual([]);
  });

  it("is not offered by any window before the server was asked there", async () => {
    const a = await openTab();
    store(a).setPrompt(threadRef, "Message");
    send(a, "message");
    store(a).setPrompt(threadRef, "Next");
    await save();
    const b = await openTab();
    await rs.advanceTimersByTimeAsync(120_000);
    hear();
    const { useDraftVersionStore } = await import("./composerDraftSync");
    expect(useDraftVersionStore.getState().offered).toEqual({});
    expect(text(b)).toBe("Next");
    expect(sends(b)).toMatchObject([{ status: "unconfirmed" }]);
    b.returnSavedSend(id("message"));
    expect(useDraftVersionStore.getState().offered[key]?.content.prompt).toBe("Message");
  });

  it("comes back with the context a plugin added, here and after a reload", async () => {
    const context = {
      scope: { ...threadRef, projectId: ProjectId.make("project") },
      pluginId: "example/plugin",
      codecId: "example/plugin/citation",
      schemaVersion: 1,
      releaseId: "release",
      generation: "generation",
      label: "Decision 1",
      reference: "1",
      projectCreatedAt: "project-created",
      threadCreatedAt: "thread-created",
      workspaceRoot: "/project",
      worktreePath: null,
      sessionId: AuthSessionId.make("session"),
      command: "recall 1",
      source: { sourceId: "decision-1", sourceRevision: "v1" },
    };
    const tab = await openTab();
    expect(store(tab).setExtensionContext(threadRef, context)).toBe(true);
    send(tab, "message");
    expect(store(tab).getComposerDraft(threadRef)).toBeNull();
    for (const each of [tab, await openTab()]) {
      each.returnSavedSend(id("message"));
      expect(store(each).getComposerDraft(threadRef)).toMatchObject({ extensionContext: context });
      expect(sends(each)).toMatchObject([{ shown: {}, deliveries: [{ messageId: "message" }] }]);
    }
  });

  it("goes to the card when a rewound message takes the composer", async () => {
    const tab = await returned();
    expect(tab.draftSync.startOwn(key, "rewind-command", true)).toBe("kept");
    expect(tab.draftSync.startOwn(key, "rewind-command", false)).toBeNull();
    store(tab).setPrompt(threadRef, "Rewound");
    await save();
    expect(sends(tab)).toMatchObject([{ deliveries: [{ messageId: "message" }] }]);
    expect(sends(tab)[0]!.shown).toBeUndefined();
    expect(await reachable()).toEqual(["Message", "Rewound"]);
  });

  const block = () =>
    rs.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });

  it("is not offered beside an edit of it that there is no room for", async () => {
    const tab = await returned();
    block();
    store(tab).setPrompt(threadRef, "Message, edited");
    tab.draftSync.sync();
    expect([sends(tab), await offered(), text(tab)]).toEqual([[], undefined, "Message, edited"]);
  });

  it("goes back to the composer without room for it, and says that it is not saved", async () => {
    const tab = await openTab();
    store(tab).setPrompt(threadRef, "Message");
    await save();
    const { useDraftVersionStore } = await import("./composerDraftSync");
    const full = block();
    send(tab, "message");
    // Another window could send it too.
    expect([text(tab), storedVersions()]).toEqual(["", []]);
    expect(sends(tab)).toMatchObject([{ status: "sending" }]);
    tab.returnFailedSend(id("message"));
    expect(text(tab)).toBe("Message");
    expect(sends(tab)).toMatchObject([{ shown: {}, deliveries: [{ messageId: "message" }] }]);
    tab.draftSync.sync();
    expect(useDraftVersionStore.getState().unsaved.has(key)).toBe(true);
    full.mockRestore();
    tab.draftSync.sync();
    expect(await reachable()).toEqual(["Message"]);
    tab.settleSavedSend(id("message"));
    expect([text(tab), await reachable()]).toEqual(["", []]);
  });

  it.each(["there is room", "the composer is empty"])(
    "without room for it waits beside other text until %s",
    async (until) => {
      const tab = await openTab();
      store(tab).setPrompt(threadRef, "Message");
      const full = block();
      send(tab, "message");
      store(tab).setPrompt(threadRef, "Next");
      tab.returnSavedSend(id("message"));
      expect([text(tab), await offered()]).toEqual(["Next", undefined]);
      if (until === "there is room") {
        full.mockRestore();
        tab.draftSync.sync();
        expect((await offered())?.content.prompt).toBe("Message");
      } else {
        store(tab).setPrompt(threadRef, "");
        tab.draftSync.sync();
        expect(text(tab)).toBe("Message");
      }
    },
  );

  it("goes back to the composer when storage cannot be read", async () => {
    const tab = await openTab();
    store(tab).setPrompt(threadRef, "Message");
    send(tab, "message");
    rs.spyOn(storage, "key").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    tab.returnFailedSend(id("message"));
    expect(text(tab)).toBe("Message");
    expect(sends(tab)).toMatchObject([{ shown: {} }]);
  });
});

it("keeps every message that three windows send at once", async () => {
  const tabs = [await openTab(), await openTab(), await openTab()];
  const names: string[] = [];
  for (let round = 0; round < 12; round += 1) {
    for (const [index, tab] of tabs.entries()) {
      const name = `message ${round}-${index}`;
      names.push(name);
      const target = scopeThreadRef(here, ThreadId.make(`thread-${index}`));
      store(tab).setPrompt(target, name);
      send(tab, name, { target });
    }
  }
  const later = await openTab();
  const kept = Object.values(store(later).savedSendsByThreadKey).flat();
  expect(kept.map(({ draft }) => draft.prompt).toSorted()).toEqual(names.toSorted());
});

it.each<[string, (tab: Tab) => unknown]>([
  ["its thread", (tab) => store(tab).clearDraftThread(threadRef, { erase: true })],
  ["its environment", (tab) => tab.clearComposerDraftsEnvironment(here)],
])("a message goes with %s, also in a window that is sending it", async (_name, erase) => {
  const a = await openTab();
  store(a).setPrompt(threadRef, "Message");
  send(a, "message");
  const b = await openTab();
  erase(b);
  hear();
  expect(a.hasSavedSend(id("message"))).toBe(false);
  a.returnFailedSend(id("message"));
  await save();
  expect([text(a), await reachable()]).toEqual(["", []]);
});

it("a new thread's message goes with its draft, and the draft stays while it has one", async () => {
  const tab = await openTab();
  startDraft(tab);
  store(tab).setPrompt(draftId, "Message");
  send(tab, "message", { target: draftId });
  const other = DraftId.make("another-draft");
  store(tab).setProjectDraftThreadId(project(here), other, { threadId: ThreadId.make("other") });
  expect(store(tab).getDraftSession(draftId)).toMatchObject({ threadId: "new" });
  store(tab).clearDraftThread(draftId);
  await save();
  expect(await reachable()).toEqual([]);
});

it("a version with ids that cannot be read is a text like any other", async () => {
  storage.setItem(
    "t3code:composer-draft:v1:later",
    JSON.stringify({
      id: "later",
      draftKey: key,
      savedAt: 1,
      startedAt: 1,
      replaces: [],
      sending: true,
      content: { prompt: "Message", attachments: [], sent: { kind: "later", deliveries: [] } },
    }),
  );
  const tab = await openTab();
  expect(sends(tab)).toEqual([] satisfies ReadonlyArray<SavedSend>);
  store(tab).setPrompt(threadRef, "Next");
  await save();
  const { useDraftVersionStore } = await import("./composerDraftSync");
  expect(useDraftVersionStore.getState().offered[key]?.content.prompt).toBe("Message");
});
