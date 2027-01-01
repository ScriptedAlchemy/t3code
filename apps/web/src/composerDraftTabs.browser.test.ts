import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, rs } from "@rstest/core";

import { closeDraftTabs, duplicateDraftTab, type DraftTab, openDraftTab } from "../test/draftTab";
import { draftHistory } from "./composerDraftHistory";
import { isSentMessage } from "./composerDraftVersions";

// Real tabs of one browser, each with the real draft store. Only sending is stood in for.
const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const otherRef = { ...threadRef, threadId: ThreadId.make("other") };
const key = scopedThreadKey(threadRef);
const open = () => openDraftTab(threadRef);
/** The texts a user can still reach, whatever tabs are open, once the writes of `tabs` are here. */
const saved = async (...tabs: ReadonlyArray<DraftTab>) => {
  await Promise.all(tabs.map((tab) => tab.writesArrived()));
  return draftHistory()
    .visibleDraftVersions(draftHistory().readDraftVersions(localStorage, isSentMessage), key)
    .map(({ content }) => (content as { prompt: string }).prompt)
    .toSorted();
};
const openFirst = async (text: string) => {
  await closeDraftTabs();
  localStorage.clear();
  const a = await open();
  if (text !== "") await a.run("store.setPrompt(ref, arg); app.saveComposerDrafts();", text);
  return a;
};
/** Two tabs with the same text, in an empty browser. */
const openTwo = async (text = "") => {
  const a = await openFirst(text);
  return { a, b: await open() };
};
const soon = (check: () => Promise<void>) => rs.waitFor(check, { timeout: 5_000 });

/** What the app's Send does with a message, and what it learns when the server never got it. */
const send = (id: string) => `store.clearComposerContent(ref, { savedSend: { kind: "thread",
  deliveries: [{ threadId: ref.threadId, commandId: "${id}-command", messageId: "${id}" }],
  settings: { runtimeMode: "full-access", interactionMode: "default", modelSelectionByProvider: {},
    activeProvider: null } } });`;
const isNotThere = (id: string) => `app.returnSavedSend("${id}");`;

describe("two real tabs", () => {
  it("hand one draft back and forth while only one is typed in", async () => {
    const { a, b } = await openTwo();
    await a.type("Fix the build");
    await soon(async () => expect(await b.text()).toBe("Fix the build"));
    await b.type("Fix the build and the tests");
    await soon(async () => expect(await a.text()).toBe("Fix the build and the tests"));
    expect([await a.offered(), await b.offered()]).toEqual([null, null]);
    expect(await saved(a, b)).toEqual(["Fix the build and the tests"]);
    // Nothing of the earlier saves is left behind.
    expect(draftHistory().readDraftVersions(localStorage, isSentMessage)).toHaveLength(1);
  });

  it("keep both texts when both type, and each tab its own after a reload", async () => {
    const { a, b } = await openTwo("Fix the build");
    await Promise.all([a.type("From A"), b.type("From B")]);
    await Promise.all([a.save(), b.save()]);
    expect(await saved(a, b)).toEqual(["From A", "From B"]);
    await soon(async () => expect(await a.offered()).toBe("From B"));
    await soon(async () => expect(await b.offered()).toBe("From A"));
    await Promise.all([a.act("reload"), b.act("reload")]);
    expect([await a.text(), await b.text()]).toEqual(["From A", "From B"]);
    await Promise.all([a.act("close"), b.act("close")]);
    const later = await open();
    expect([await later.text(), await later.offered()].toSorted()).toEqual(["From A", "From B"]);
  });

  it("keep both texts when a duplicated tab and the first one type at once", async () => {
    const { a } = await openTwo("Fix the build");
    const copy = await duplicateDraftTab(a);
    expect(await copy.text()).toBe("Fix the build");
    await Promise.all([a.type("From the first"), copy.type("From the copy")]);
    await Promise.all([a.save(), copy.save()]);
    expect(await saved(a, copy)).toEqual(["From the copy", "From the first"]);
    expect(await a.text()).toBe("From the first");
    expect(await copy.text()).toBe("From the copy");
  });

  it("keep what a tab saved when it dies, and offer it", async () => {
    const { a, b } = await openTwo("Fix the build");
    // Keep A on the original version even if B's autosave arrives before A types.
    await a.openMenu();
    await b.type("From B");
    await a.type("From A");
    await a.save();
    await a.act("kill");
    await soon(async () => expect(await b.offered()).toBe("From A"));
    expect(await b.text()).toBe("From B");
  });
});

describe("a message sent in one real tab", () => {
  it("is gone from the others, also after a reload and in a new tab", async () => {
    const { a, b } = await openTwo("Fix the build");
    await a.send();
    await soon(async () => expect(await b.text()).toBe(""));
    await b.save();
    const [, later] = await Promise.all([b.act("reload"), open()]);
    expect([await b.text(), await later.text(), await saved(a, b)]).toEqual(["", "", []]);
  });

  it("cannot be sent again by a tab with a menu open", async () => {
    const { a, b } = await openTwo("Fix the build");
    await b.openMenu();
    await a.send();
    // It heard of the send, but changes nothing while a menu is open.
    await soon(async () => expect(await b.text()).toBe("Fix the build"));
    expect(await b.maySend()).toBe(false);
    expect(await b.text()).toBe("");
    expect(await b.maySend()).toBe(true);
    expect(await saved(a, b)).toEqual([]);
  });

  it("cannot be sent again by a tab that was asleep", async () => {
    const { a, b } = await openTwo("Run the tests");
    await b.act("freeze");
    await a.send();
    await b.act("wake");
    await b.maySend();
    expect(await b.text()).toBe("");
  });

  it("leaves what a sleeping tab typed itself, which that tab may send", async () => {
    const { a, b } = await openTwo("Fix the build");
    // Keep A on the original version even if B's autosave arrives before B sleeps, or A would
    // send B's words.
    await a.openMenu();
    await b.type("Fix the build and the tests");
    await b.act("freeze");
    await a.send();
    await b.act("wake");
    expect(await b.maySend()).toBe(true);
    expect(await b.text()).toBe("Fix the build and the tests");
    expect(await saved(a, b)).toEqual(["Fix the build and the tests"]);
  });

  it("leaves its composer empty, so that a second Enter sends nothing", async () => {
    const { a, b } = await openTwo("Fix the build");
    await Promise.all([a.type("From A"), b.type("From B")]);
    await Promise.all([a.save(), b.save()]);
    await a.send();
    const secondEnter = async () => {
      expect(await a.text()).toBe("");
      await a.maySend();
      expect(await a.text()).toBe("");
    };
    await secondEnter();
    await b.type("From B, more");
    await b.save();
    await soon(async () => expect(await a.offered()).toBe("From B, more"));
    await secondEnter();
    await a.act("reload");
    await secondEnter();
    expect(await a.offered()).toBe("From B, more");
    // A text that is started after the send is new, and an unused tab shows it as before.
    await b.send();
    await b.type("Next message");
    await soon(async () => expect(await a.text()).toBe("Next message"));
  });

  it("comes back once when it could not be sent, and a stale tab then shows it first", async () => {
    const { a, b } = await openTwo("Fix the build");
    await b.openMenu();
    await a.send();
    await a.type("Fix the build");
    await a.save();
    // The same words are there again, but B's user has not seen that yet.
    expect(await b.maySend()).toBe(false);
    expect(await b.text()).toBe("Fix the build");
    expect(await b.maySend()).toBe(true);
    await b.send();
    await soon(async () => expect(await a.text()).toBe(""));
    expect(await saved(a, b)).toEqual([]);
  });

  it("comes back beside what was typed since, once", async () => {
    const { a, b } = await openTwo("Fix the build");
    await a.run(send("failed"));
    await a.type("Next message");
    await a.run(isNotThere("failed") + isNotThere("failed"));
    expect(await a.text()).toBe("Next message");
    expect(await saved(a)).toEqual(["Fix the build", "Next message"]);
    // The other tab asks the server itself.
    await soon(async () => expect(await b.text()).toBe("Next message"));
    await b.run(isNotThere("failed"));
    await soon(async () => expect(await b.offered()).not.toBeNull());
  });

  it.each(["the composer", "the card"])(
    "is not lost when another tab changes it in %s during a second send that fails",
    async (place) => {
      const { a, b } = await openTwo("Fix the build");
      await a.run(send("again") + isNotThere("again"));
      if (place === "the card") await b.type("Next message");
      await b.run(isNotThere("again"));
      await a.run(send("again"));
      await soon(async () =>
        expect([await b.text(), await b.offered()]).toEqual([
          place === "the card" ? "Next message" : "",
          null,
        ]),
      );
      await b.type("Fix the build, edited");
      await b.save();
      await a.run(`app.returnFailedSend("again");`);
      await a.run(isNotThere("again"));
      const both = ["Fix the build", "Fix the build, edited"];
      expect([await a.text(), await a.offered()].toSorted()).toEqual(both);
      expect(await saved(a, b)).toEqual(both);
    },
  );
});

describe("a message whose attachments are still uploading", () => {
  const sendWithUpload = `${send("upload")} app.finish = () => app.settleSavedSend("upload");`;

  it("cannot be sent by another tab, and is not lost when its tab dies", async () => {
    const { a, b } = await openTwo("Fix the build");
    await b.openMenu();
    await a.run(sendWithUpload);
    await soon(async () => expect(await saved()).toEqual(["Fix the build"]));
    expect(await b.maySend()).toBe(false);
    expect([await b.text(), await b.offered()]).toEqual(["", null]);
    await a.act("reload");
    await a.run(isNotThere("upload"));
    expect(await a.text()).toBe("Fix the build");
  });

  it("is gone everywhere once it was sent, and what was typed meanwhile stays", async () => {
    const { a, b } = await openTwo("Fix the build");
    await a.run(sendWithUpload);
    await a.run("app.finish();");
    await soon(async () => expect(await saved()).toEqual([]));
    await soon(async () => expect(await b.text()).toBe(""));

    await a.type("Run the tests");
    await a.save();
    await a.run(sendWithUpload);
    await a.type("Typed meanwhile");
    await a.save();
    await a.run("app.finish();");
    await a.save();
    expect(await saved(a)).toEqual(["Typed meanwhile"]);
    expect(await a.text()).toBe("Typed meanwhile");
  });
});

describe("a message that could not be sent", () => {
  it("is offered itself, not what was typed while its file uploaded", async () => {
    const { a } = await openTwo("First message");
    await a.run(send("first"));
    await a.type("Second message");
    await a.save();
    await a.run(isNotThere("first"));
    expect(await a.text()).toBe("Second message");
    expect(await saved(a)).toEqual(["First message", "Second message"]);
  });

  it("does not bring back an earlier one when it was too big to save", async () => {
    const { a } = await openTwo("Yes, delete it");
    await a.run(send("answer"));
    await a.run("app.settleSavedSend('answer');");
    await a.type(`Too big ${"x".repeat(6_000_000)}`);
    await a.save();
    await a.run(send("big"));
    await a.type("Next message");
    await a.run(isNotThere("big"));
    expect(await saved(a)).toEqual(["Next message"]);
  });
});

it("another version waits until the message being sent has uploaded", async () => {
  const { a, b } = await openTwo("Fix the build");
  await Promise.all([a.type("With a file"), b.type("From B")]);
  await Promise.all([a.save(), b.save()]);
  await soon(async () => expect(await a.offered()).toBe("From B"));
  const useOther =
    "return app.draftSync.showOther(key, app.useDraftVersionStore.getState().offered[key].id);";
  await a.run(send("with-file"));
  // The message has a version of its own, so the composer is free while it goes out.
  expect(await a.run(useOther)).toBeNull();
  expect(await a.text()).toBe("From B");
  expect(await saved(a, b)).toEqual(["From B", "With a file"]);
  await a.run("app.settleSavedSend('with-file');");
  await soon(async () => expect(await saved()).toEqual(["From B"]));
  expect(await a.text()).toBe("From B");
});

it("two tabs with one new thread keep both texts, and a thread to send them in", async () => {
  const { a, b } = await openTwo();
  const start = `const id = app.DraftId.make("new-thread");
    store.setProjectDraftThreadId({ environmentId: ref.environmentId, projectId: "project" }, id, { threadId: "reserved" });
    store.setPrompt(id, "Start");`;
  const read =
    "return store.getDraftSession('new-thread') && store.getComposerDraft('new-thread')?.prompt;";
  await a.run(start);
  await a.save();
  await soon(async () => expect(await b.run(read)).toBe("Start"));
  await Promise.all([
    a.run("store.setPrompt('new-thread', 'From A');"),
    b.run("store.setPrompt('new-thread', 'From B');"),
  ]);
  await Promise.all([a.save(), b.save()]);
  // A sends its message, which makes the thread and ends the draft in this browser.
  await a.run("store.clearComposerContent('new-thread'); store.clearDraftThread('new-thread');");
  await a.save();
  await a.act("close");
  await b.act("close");
  const later = await open();
  expect(await later.run(read)).toBe("From B");
});

describe("a draft erased in one real tab", () => {
  it.each([
    ["its thread", "store.clearDraftThread(ref, { erase: true });"],
    ["its environment", "app.clearComposerDraftsEnvironment(ref.environmentId);"],
  ])("with %s is not written back by a tab that slept", async (_name, erase) => {
    const a = await openFirst("Fix the build");
    const [b, closed] = await Promise.all([open(), open()]);
    await a.run("store.setPrompt(arg, 'Elsewhere'); app.saveComposerDrafts();", otherRef);
    // It could not save any more before it went to sleep.
    await b.run(`app.setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = () => { throw new DOMException("Asleep", "QuotaExceededError"); };
      store.setPrompt(ref, "Typed and not saved yet");`);
    await b.act("freeze");
    await closed.type("From a closed tab");
    await closed.save();
    await closed.act("close");
    await a.run(erase);
    expect(await saved(a)).toEqual([]);
    await b.act("wake");
    await b.run("Storage.prototype.setItem = app.setItem; app.draftSync.sync();");
    expect(await b.text()).toBe("");
    expect(await saved(a, b)).toEqual([]);
    // The thread can be used again.
    await b.type("After that");
    await b.save();
    expect(await saved(b)).toEqual(["After that"]);
  });
});

it.each([
  ["thread", "is open", "store.clearDraftThread(ref, { erase: true });"],
  ["thread", "fell asleep", "store.clearDraftThread(ref, { erase: true });"],
  ["environment", "is open", "app.clearComposerDraftsEnvironment(ref.environmentId);"],
  ["environment", "fell asleep", "app.clearComposerDraftsEnvironment(ref.environmentId);"],
])(
  "a draft erased with its %s stays erased when a tab that %s was just typed in",
  async (...row) => {
    const [, state, erase] = row;
    const { a, b } = await openTwo("Fix the build");
    await b.type("Typed just before");
    if (state === "fell asleep") await b.act("freeze");
    await a.run(erase);
    if (state === "fell asleep") await b.act("wake");
    // B heard of the mark, which comes last. Its own page knows first whether it wrote anything back.
    await soon(async () => expect(await b.text()).toBe(""));
    await b.save();
    const left =
      "return Object.keys(localStorage).filter((each) => each.includes('composer-draft:v1:'));";
    expect(await b.run(left)).toEqual([]);
    await soon(async () => expect([await a.run(left), await a.text()]).toEqual([[], ""]));
  },
);

describe("the browser's storage", () => {
  const image = (id: string, size: number) => ({
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: size,
    dataUrl: `data:image/png;base64,${"A".repeat(size)}`,
  });
  const addImage = `store.addImages(ref, app.hydrateImagesFromPersisted([arg]));
    await store.syncPersistedAttachments(ref, [arg]);`;
  const expectFill = async (tab: DraftTab, length: number | null) => {
    const actual = await tab.run<number | null>(
      `const size = () => localStorage.getItem("fill")?.length ?? null;
       if (size() !== arg) {
         await new Promise(resolve => {
           const onStorage = event => {
             if (event.key !== "fill" || size() !== arg) return;
             window.removeEventListener("storage", onStorage);
             resolve();
           };
           window.addEventListener("storage", onStorage);
         });
       }
       return size();`,
      length,
    );
    expect(actual).toBe(length);
  };
  /** Leaves about this much room, and gives it back at the end of the test. */
  const fill = async (room: number, ...tabs: ReadonlyArray<DraftTab>) => {
    // Replacing a multi-megabyte value at every step sends both values to every other tab.
    const probes: string[] = [];
    let size = 0;
    for (let step = 6_000_000; step >= 1_000; step = Math.floor(step / 2)) {
      const name = `probe-${step}`;
      try {
        localStorage.setItem(name, "x".repeat(step));
        probes.push(name);
        size += step;
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "QuotaExceededError")) throw error;
      }
    }
    for (const name of probes) localStorage.removeItem(name);
    const length = Math.max(0, size - 2_000 - room);
    localStorage.setItem("fill", "x".repeat(length));
    await Promise.all(tabs.map((tab) => expectFill(tab, length)));
    return { [Symbol.dispose]: () => localStorage.removeItem("fill") };
  };
  const isUnsaved = (one: DraftTab) =>
    one.run<boolean>("return app.useDraftVersionStore.getState().unsaved.has(key);");

  it("keeps the saved image draft until there is room for its replacement", async () => {
    const { a, b } = await openTwo("With an image");
    await a.run(addImage, image("photo", 400_000));
    using _full = await fill(100_000, a, b);
    await a.type("With an image, and more");
    await a.save();
    expect(await isUnsaved(a)).toBe(true);
    expect(await a.text()).toBe("With an image, and more");
    expect(await saved(a)).toEqual(["With an image"]);
    await b.act("reload");
    expect(await b.text()).toBe("With an image");
    expect(await b.run("return store.getComposerDraft(ref).images.length;")).toBe(1);

    await a.run("localStorage.removeItem('fill'); app.draftSync.sync();");
    expect(await isUnsaved(a)).toBe(false);
    expect(await saved(a)).toEqual(["With an image, and more"]);
    await soon(async () => expect(await b.text()).toBe("With an image, and more"));
    expect(await b.run("return store.getComposerDraft(ref).images.length;")).toBe(1);
  });

  it("says when it is full, and keeps the text on the page and what was saved", async () => {
    const { a, b } = await openTwo("Saved before");
    using full = await fill(0, a, b);
    const long = `Too long ${"x".repeat(20_000)}`;
    await a.type(long);
    await a.save();
    expect(await isUnsaved(a)).toBe(true);
    expect(await a.text()).toBe(long);
    expect(await saved(a)).toEqual(["Saved before"]);
    // The other tab's short text still fits.
    await b.type("Short");
    await b.save();
    expect(await isUnsaved(b)).toBe(false);
    full[Symbol.dispose]();
    await expectFill(a, null);
    await a.maySend();
    expect(await isUnsaved(a)).toBe(false);
    expect(await saved(a, b)).toEqual(["Short", long]);
  });

  it.each(["is nearly full", "takes nothing"])(
    "leaves the other tab's text alone when it %s and a save fails",
    async (state) => {
      const { a, b } = await openTwo("Saved before");
      using _full = await fill(state === "takes nothing" ? 100_000 : 0, a, b);
      if (state === "takes nothing")
        await b.run(
          "Storage.prototype.setItem = () => { throw new DOMException('', 'QuotaExceededError'); };",
        );
      await b.type(`Too long ${"x".repeat(20_000)}`);
      // Every change the other tab hears of counts, also one that is taken back at once.
      await a.run(`app.seen = new Set();
        app.useComposerDraftStore.subscribe((state) =>
          app.seen.add(state.draftsByThreadKey[key]?.prompt ?? ""));`);
      await b.save();
      expect(await isUnsaved(b)).toBe(true);
      // A hears of B's changes in their order, so of this one last.
      await b.run("localStorage.removeItem('fill');");
      await expectFill(a, null);
      expect(await a.text()).toBe("Saved before");
      expect(
        await a.run("return [...app.seen].filter((text) => text !== 'Saved before');"),
      ).toEqual([]);
      expect(await saved(a)).toEqual(["Saved before"]);
    },
  );

  it("has drafts of the version before, which are read once and not lost", async () => {
    await closeDraftTabs();
    localStorage.clear();
    const old = (prompt: string, extra: object = {}) =>
      localStorage.setItem(
        "t3code:composer-drafts:v1",
        JSON.stringify({
          version: 9,
          state: {
            draftsByThreadKey: { [key]: { prompt, attachments: [image("photo", 100)], ...extra } },
            draftThreadsByThreadKey: {},
            logicalProjectDraftThreadKeyByLogicalProjectKey: {},
          },
        }),
      );
    old("From the old version", { interactionMode: "plan" });
    const a = await open();
    expect(await a.text()).toBe("From the old version");
    expect(await a.run("return store.getComposerDraft(ref).interactionMode;")).toBe("plan");
    expect(await a.run("return store.getComposerDraft(ref).images.length;")).toBe(1);
    await a.save();
    await a.act("reload");
    expect(await a.text()).toBe("From the old version");
    expect(await a.offered()).toBeNull();
    // An old tab beside it goes on writing the old way, over the whole draft.
    await a.type("From the new version");
    await a.save();
    old("From the old tab");
    await soon(async () => expect(await a.offered()).toBe("From the old tab"));
    old("From the old tab, more");
    await soon(async () => expect(await a.offered()).toBe("From the old tab, more"));
    expect(await saved(a)).toEqual(["From the new version", "From the old tab, more"]);
    await a.send();
    await a.act("reload");
    expect(await a.text()).toBe("");
    expect(await saved(a)).toEqual(["From the old tab, more"]);
  });
});
