import { describe, expect, it } from "@rstest/core";

import { releasableAttachments } from "./draftVersionRules.ts";
import { createNativeDraftVersionStorage } from "./nativeDraftVersionStorage.ts";
import {
  type ComposerDraftHistory,
  createNativeDraftHistory,
  createNativeDraftVersions,
} from "./nativeDraftVersions.ts";

interface Draft {
  readonly text: string;
  readonly attachments: ReadonlyArray<{ readonly id: string; readonly fileUri: string }>;
}

let tick = 10_000;
const now = () => tick;
const native = createNativeDraftHistory(now);

/** One app process: its draft store, and the versions file it shares with nothing else. */
function app(
  drafts: Map<string, Draft>,
  storage = createNativeDraftVersionStorage({ entries: {}, changed: () => {} }),
  history: () => ComposerDraftHistory = () => native,
) {
  let offered: Readonly<Record<string, { id: string; content: unknown }>> = {};
  const deferred: Array<() => void> = [];
  const versions = createNativeDraftVersions<Draft, Draft>({
    storage,
    history,
    contentOf: (draft) => (draft.text === "" && draft.attachments.length === 0 ? undefined : draft),
    readDrafts: () => Object.fromEntries(drafts),
    applyVersion: (key, content) => {
      if (content === undefined) drafts.delete(key);
      else drafts.set(key, content as Draft);
      return true;
    },
    belongsToEnvironment: (key, environmentId) => key.startsWith(`${environmentId}:`),
    now,
    defer: (run) => {
      deferred.push(run);
      return () => {};
    },
    publish: (state) => (offered = state.offered),
  });
  return { versions, offered: () => offered, storage, deferred };
}

const draft = (text: string, ...files: string[]): Draft => ({
  text,
  attachments: files.map((file) => ({ id: file, fileUri: `file:///${file}` })),
});

describe("native draft versions", () => {
  it("keeps every existing draft as it was on the first start", () => {
    const drafts = new Map([["env:t", draft("kept", "a.png")]]);
    const { versions, storage } = app(drafts);
    versions.open();
    expect(drafts.get("env:t")).toEqual(draft("kept", "a.png"));
    const saved = native.readDraftVersions(storage, () => false);
    expect(saved.map((version) => version.content)).toEqual([draft("kept", "a.png")]);
    // A send clears the draft, and its version goes with it.
    drafts.delete("env:t");
    tick += 1;
    versions.sync();
    expect(native.readDraftVersions(storage, () => false)).toEqual([]);
  });

  it("offers a version the history keeps beside the shown one and puts it in the store", () => {
    const drafts = new Map([["env:t", draft("mine")]]);
    const { versions, offered, storage } = app(drafts);
    versions.open();
    // A version the shown one does not continue, as a plugin history or another writer keeps.
    tick += 1;
    native.saveDraftVersion(storage, () => false, {
      draftKey: "env:t",
      content: draft("theirs", "b.png"),
      after: [],
    });
    versions.sync();
    const other = offered()["env:t"]!;
    expect(other.content).toEqual(draft("theirs", "b.png"));
    // Its files stay while no composer shows it.
    expect(versions.hiddenAttachments()).toEqual(draft("", "b.png").attachments);
    expect(versions.showOther("env:t", other.id)).toBeNull();
    expect(drafts.get("env:t")).toEqual(draft("theirs", "b.png"));
    expect(offered()["env:t"]?.content).toEqual(draft("mine"));
    versions.discard("env:t", offered()["env:t"]!.id);
    expect(offered()["env:t"]).toBeUndefined();
  });

  it("waits while the user types before another version replaces the composer", () => {
    const drafts = new Map<string, Draft>();
    const storage = createNativeDraftVersionStorage({ entries: {}, changed: () => {} });
    const { versions, deferred } = app(drafts, storage);
    versions.open();
    // Another writer of the same storage continues this composer's draft.
    const other = app(new Map([["env:t", draft("continued")]]), storage);
    other.versions.open();
    versions.edited();
    versions.sync();
    expect(drafts.has("env:t")).toBe(false);
    expect(deferred.length).toBeGreaterThan(0);
    tick += 2_000;
    deferred.at(-1)!();
    expect(drafts.get("env:t")).toEqual(draft("continued"));
  });

  it("erases a removed environment's versions", () => {
    const drafts = new Map([
      ["env:t", draft("gone")],
      ["other:t", draft("kept")],
    ]);
    const { versions, storage } = app(drafts);
    versions.open();
    drafts.delete("env:t");
    versions.erase(["env:t"], "env");
    expect(
      native.readDraftVersions(storage, () => false).map((version) => version.draftKey),
    ).toEqual(["other:t"]);
  });

  it("saves through the selected composer.drafts history", () => {
    const keys: string[] = [];
    const plugin: ComposerDraftHistory = {
      ...native,
      saveDraftVersion: (storage, validate, input) => {
        keys.push(input.draftKey);
        return native.saveDraftVersion(storage, validate, input);
      },
    };
    const drafts = new Map([["env:t", draft("through the plugin")]]);
    const { versions } = app(drafts, undefined, () => plugin);
    versions.open();
    expect(keys).toEqual(["env:t"]);
  });

  it("keeps the files a hidden version names when its composer is discarded", () => {
    const drafts = new Map([["env:t", draft("mine", "a.png")]]);
    const { versions, storage } = app(drafts);
    versions.open();
    tick += 1;
    native.saveDraftVersion(storage, () => false, {
      draftKey: "env:t",
      content: draft("other", "b.png"),
      after: [],
    });
    versions.sync();
    // A new chat discarded with both files: only the one no hidden version names is released.
    expect(
      releasableAttachments(
        [...draft("", "a.png", "b.png").attachments],
        versions.hiddenAttachments(),
        (a, b) => a.fileUri === b.fileUri,
      ),
    ).toEqual(draft("", "a.png").attachments);
  });
});
