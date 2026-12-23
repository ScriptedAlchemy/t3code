import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { projectKnowledgeContextRecord } from "@t3tools/client-runtime/projectKnowledge";
import { EnvironmentId, ProjectFactId, ProjectId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { hydrateImagesFromPersisted, type useComposerDraftStore } from "./composerDraftStore";
import { createMemoryStorage } from "./lib/storage";

// One thread open in two tabs. Real draft stores share one storage; no design is assumed.
type Tab = ReturnType<(typeof useComposerDraftStore)["getState"]>;
const threadRef = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("thread"));
const SAVE_DELAY_MS = 300;
const wait = () => vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
/** The page goes away in the normal way, which saves what is pending in every tab still open. */
const closeAll = () => window.dispatchEvent(new Event("beforeunload"));

let storage: ReturnType<typeof createMemoryStorage>;
beforeEach(() => {
  storage = createMemoryStorage();
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", new EventTarget());
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

const openTab = async (): Promise<Tab> => {
  vi.resetModules();
  vi.stubGlobal("sessionStorage", createMemoryStorage());
  return (await import("./composerDraftStore")).useComposerDraftStore.getState();
};
const openTabs = async (text = "") => {
  if (text !== "") {
    (await openTab()).setPrompt(threadRef, text);
    await wait();
  }
  return { a: await openTab(), b: await openTab() };
};
/** Everything a tab opened from now on could still show, wherever it is kept. */
const kept = () =>
  Array.from({ length: storage.length }, (_, index) => storage.getItem(storage.key(index)!)).join(
    "\n",
  );
const countKept = (text: string) => kept().split(text).length - 1;
const comment = (text: string) => ({
  id: text,
  sectionId: "diff",
  sectionTitle: "Diff",
  filePath: "a.ts",
  startIndex: 0,
  endIndex: 0,
  rangeLabel: "L1",
  text,
  diff: "+x",
});

describe("text typed in two tabs", () => {
  it("is kept when both start empty", async () => {
    const { a, b } = await openTabs();
    a.setPrompt(threadRef, "Words from A");
    await wait();
    b.setPrompt(threadRef, "Words from B");
    await wait();
    closeAll();
    expect(kept()).toContain("Words from A");
    expect(kept()).toContain("Words from B");
  });

  it("is kept when both edit the same text differently", async () => {
    const { a, b } = await openTabs("Fix the build");
    a.setPrompt(threadRef, "Fix the build on Linux");
    b.setPrompt(threadRef, "Fix the build and the tests");
    await wait();
    closeAll();
    expect(kept()).toContain("Fix the build on Linux");
    expect(kept()).toContain("Fix the build and the tests");
  });

  it("is kept when one tab closes while the other saves", async () => {
    const { a, b } = await openTabs();
    a.setPrompt(threadRef, "Words from A");
    b.setPrompt(threadRef, "Words from B");
    closeAll();
    expect(kept()).toContain("Words from A");
    expect(kept()).toContain("Words from B");
  });

  it("is kept when a tab that slept through it types", async () => {
    const { a, b } = await openTabs("Fix the build");
    a.setPrompt(threadRef, "Fix the build on Linux");
    await wait();
    // B gets no event while it is frozen, and its user types as soon as it wakes.
    b.setPrompt(threadRef, "Fix the build and the tests");
    await wait();
    expect(kept()).toContain("Fix the build on Linux");
    expect(kept()).toContain("Fix the build and the tests");
  });
});

describe("a draft that one tab sends or clears", () => {
  it.each([
    ["saved before", true],
    ["still typed", false],
  ])("leaves what the other tab wrote: %s", async (_name, savedBefore) => {
    const { a, b } = await openTabs("Fix the build");
    b.setPrompt(threadRef, "Fix the build and the tests");
    if (savedBefore) await wait();
    a.clearComposerContent(threadRef);
    await wait();
    closeAll();
    expect(kept()).toContain("Fix the build and the tests");
  });

  it.each([
    ["picks plan mode", (tab: Tab) => tab.setInteractionMode(threadRef, "plan")],
    ["picks an access mode", (tab: Tab) => tab.setRuntimeMode(threadRef, "approval-required")],
  ])("does not come back when the other tab only %s", async (_name, act) => {
    const { a, b } = await openTabs("Sent message");
    a.clearComposerContent(threadRef);
    await wait();
    expect(countKept("Sent message")).toBe(0);
    act(b);
    await wait();
    closeAll();
    expect(countKept("Sent message")).toBe(0);
  });
});

const image = {
  id: "image",
  name: "Attached in A",
  mimeType: "image/png",
  sizeBytes: 1,
  dataUrl: "data:image/png;base64,AA==",
};
const file = {
  type: "file" as const,
  id: "file",
  name: "Attached in A",
  mimeType: "text/plain",
  sizeBytes: 1,
  file: new File(["x"], "Attached in A"),
};
const annotation = {
  id: "annotation",
  pageUrl: "http://localhost:3000/",
  pageTitle: "Page",
  comment: "Attached in A",
  elements: [],
  regions: [{ id: "region", rect: { x: 1, y: 1, width: 1, height: 1 } }],
  strokes: [],
  styleChanges: [],
  screenshot: null,
  createdAt: "2026-12-22T10:00:00.000Z",
};
const knowledge = projectKnowledgeContextRecord({
  environmentId: threadRef.environmentId,
  projectId: ProjectId.make("project"),
  selections: [{ kind: "fact", factId: ProjectFactId.make("Attached in A"), revision: 1 }],
  maxBytes: 48_000,
});
const reply = { kind: "response", contextId: "reply", text: "Attached in A" } as never;

describe("what one tab attached while the other typed", () => {
  it.each<[string, (tab: Tab) => unknown]>([
    [
      "a comment from a side panel",
      (tab) => tab.addReviewComment(threadRef, comment("Attached in A"), { insertAtCaret: false }),
    ],
    ["an annotation", (tab) => tab.addPreviewAnnotation(threadRef, annotation)],
    ["a file", (tab) => tab.addFiles(threadRef, [file])],
    ["a reply", (tab) => tab.setReplyTo(threadRef, reply)],
    ["project knowledge", (tab) => tab.setKnowledgeContext(threadRef, knowledge)],
    [
      "an image",
      (tab) => {
        tab.addImages(threadRef, hydrateImagesFromPersisted([image]));
        return tab.syncPersistedAttachments(threadRef, [image]);
      },
    ],
  ])("is kept: %s", async (_name, attach) => {
    const { a, b } = await openTabs("Fix the build");
    await attach(a);
    await wait();
    expect(countKept("Attached in A"), "saved by A").toBeGreaterThan(0);
    b.setPrompt(threadRef, "Fix the build and the tests");
    await wait();
    closeAll();
    expect(countKept("Attached in A"), "after B saved").toBeGreaterThan(0);
    expect(kept()).toContain("Fix the build and the tests");
  });
});

// A limit that also exists with one tab: nothing was written yet.
it("loses text typed less than the save delay before a crash", async () => {
  const tab = await openTab();
  tab.setPrompt(threadRef, "Typed just now");
  await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS - 1);
  expect(kept()).not.toContain("Typed just now");
  await vi.advanceTimersByTimeAsync(1);
  expect(kept()).toContain("Typed just now");
});
