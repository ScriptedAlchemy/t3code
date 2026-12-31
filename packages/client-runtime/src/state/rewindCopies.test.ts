import { describe, expect, it } from "@rstest/core";

import {
  createDocumentRewindCopyStore,
  createRewindCopies,
  type NativeRewindCopy,
  type RewindCopyDocument,
} from "./rewindCopies.ts";

const copy = (commandId: string, threadId = "t", environmentId = "env"): NativeRewindCopy => ({
  commandId,
  environmentId,
  threadId,
  message: { approvalId: `rewind:${commandId}`, text: "hello", attachments: [] },
  files: [{ name: "a.png", type: "image/png", base64: "AAEC" }],
});

/** A document like the host's: each write replaces it whole, or fails and leaves it. */
function document(initial?: string) {
  const disk = { text: initial, failWrites: false, writes: 0 };
  const doc: RewindCopyDocument = {
    read: async () => disk.text,
    write: async (text) => {
      if (disk.failWrites) throw new Error("disk full");
      disk.writes += 1;
      disk.text = text;
    },
  };
  return { disk, doc };
}

describe("rewind copies", () => {
  it("keeps a saved copy, files included, for the app's next start", async () => {
    const { disk, doc } = document();
    await createRewindCopies(createDocumentRewindCopyStore<NativeRewindCopy>(doc)).save(
      copy("c1"),
      0,
    );
    const restarted = createRewindCopies(
      createDocumentRewindCopyStore<NativeRewindCopy>(document(disk.text).doc),
    );
    await restarted.refresh();
    expect(restarted.snapshot().copies).toEqual([copy("c1")]);
  });

  it("rejects a save that was not written, and keeps nothing of it", async () => {
    const { disk, doc } = document();
    const copies = createRewindCopies(createDocumentRewindCopyStore<NativeRewindCopy>(doc));
    disk.failWrites = true;
    await expect(copies.save(copy("c1"), 0)).rejects.toThrow("disk full");
    disk.failWrites = false;
    expect(await copies.has("c1")).toBe(false);
    expect(disk.text).toBeUndefined();
  });

  it("rejects a second save of one command, so one rewind is never asked for twice", async () => {
    const { doc } = document();
    const copies = createRewindCopies(createDocumentRewindCopyStore<NativeRewindCopy>(doc));
    await copies.save(copy("c1"), 0);
    await expect(copies.save(copy("c1"), 0)).rejects.toThrow("already exists");
    expect(await copies.has("c1")).toBe(true);
  });

  it("drops a copy whose thread was erased while its message was being prepared", async () => {
    const { doc } = document();
    const copies = createRewindCopies(createDocumentRewindCopyStore<NativeRewindCopy>(doc));
    const since = copies.erasures();
    await copies.erase((scope) => scope.threadId === "t");
    await expect(copies.save(copy("c1"), since)).rejects.toThrow("removed");
    expect(await copies.has("c1")).toBe(false);
  });

  it("erases only the scope the user erased", async () => {
    const { doc } = document();
    const copies = createRewindCopies(createDocumentRewindCopyStore<NativeRewindCopy>(doc));
    await copies.save(copy("c1", "t"), 0);
    await copies.save(copy("c2", "u"), 0);
    await copies.save(copy("c3", "t", "other"), 0);
    await copies.erase((scope) => scope.environmentId === "env" && scope.threadId === "t");
    await copies.refresh();
    expect(copies.snapshot().copies.map(({ commandId }) => commandId)).toEqual(["c2", "c3"]);
  });

  it("applies changes in the order they were asked for", async () => {
    const { doc } = document();
    const store = createDocumentRewindCopyStore<NativeRewindCopy>(doc);
    await Promise.all([store.add(copy("c1")), store.remove("c1"), store.add(copy("c2"))]);
    expect((await store.list()).map(({ commandId }) => commandId)).toEqual(["c2"]);
  });

  it("leaves a document it cannot read alone, and counts its copies as still there", async () => {
    const { disk, doc } = document("{not json");
    const copies = createRewindCopies(createDocumentRewindCopyStore<NativeRewindCopy>(doc));
    await expect(copies.save(copy("c1"), 0)).rejects.toThrow();
    expect(await copies.has("c0")).toBe(true);
    expect(disk.writes).toBe(0);
  });

  it("tells subscribers which copies are in hand", () => {
    const copies = createRewindCopies(createDocumentRewindCopyStore(document().doc));
    const seen: Array<ReadonlyArray<string>> = [];
    const stop = copies.subscribe(() => seen.push([...copies.snapshot().inHand]));
    copies.hold("c1", true);
    copies.hold("c1", false);
    stop();
    copies.hold("c2", true);
    expect(seen).toEqual([["c1"], []]);
  });
});
