import { describe, expect, it } from "@rstest/core";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ComposerDraftHistory } from "@t3tools/plugin-api/ui";

import { createDraftVersionSync, type DraftVersionContent } from "./draftVersionSync.ts";
import { createNativeDraftVersionStorage } from "./nativeDraftVersionStorage.ts";
import { createSavedDraftHistory } from "./savedDrafts.ts";

type Content = DraftVersionContent & { readonly text: string };

// A fixed clock that only moves forward, so every save is newer than the last.
let tick = 1_000;
const now = () => (tick += 1);
const native = createSavedDraftHistory(now);
const defaultHistory: ComposerDraftHistory = {
  ...native,
  beginSend: () => () => {},
  sendingEnds: async () => {},
  recoverSend: async () => {},
  inStore: async () => undefined,
};
const isSentMessage = (value: unknown) =>
  typeof value === "object" && value !== null && "deliveries" in value;

/** One client: its drafts, what its composers show, and a file that holds its versions. */
type File = {
  entries: Record<string, string>;
  storage?: ReturnType<typeof createNativeDraftVersionStorage>;
};

/** The file's storage as the app loads it once; a restart loads it again. */
function storageOf(file: File, restart = false) {
  if (!file.storage || restart) {
    const storage = createNativeDraftVersionStorage({
      entries: file.entries,
      changed: () => (file.entries = { ...storage.entries() }),
    });
    file.storage = storage;
  }
  return file.storage;
}

function client(file: File, history = () => defaultHistory, restart = false) {
  const drafts = new Map<string, Content>();
  const sessionShown: Record<string, string | number | null> = {};
  let offered: Record<string, { id: string; content: Content }> = {};
  const storage = storageOf(file, restart);
  const sync = createDraftVersionSync<Content, { environmentId: string }>({
    storage,
    history,
    isSentMessage,
    shownVersions: {
      read: () => sessionShown as Record<string, string | number>,
      write: (shown) => Object.assign(sessionShown, shown),
    },
    isComposerInUse: () => false,
    now,
    // Nothing here is in use, so nothing waits.
    defer: () => () => {},
    publish: (state) => (offered = state.offered),
    readContents: () => Object.fromEntries(drafts),
    readSessions: () => ({}),
    readOldContents: () => ({}),
    dropOldContents: () => {},
    readSends: () => new Map(),
    readSent: (key) => drafts.get(key)!,
    adoptSent: () => {},
    forgetSent: () => {},
    hasLocalAttachments: () => false,
    belongsToEnvironment: (key, environmentId) => key.startsWith(`${environmentId}:`),
    show: (key, version) => {
      if (version) drafts.set(key, version.content);
      else drafts.delete(key);
      return false;
    },
  });
  return { drafts, sync, offered: () => offered, storage };
}

const content = (text: string): Content => ({ text, attachments: [] });
const versionsIn = (file: File) =>
  Object.keys(file.entries).filter((key) => key.startsWith("t3code:composer-draft:v1:"));

describe("the draft-version engine on a native client", () => {
  it("saves each draft as a version that a restarted app opens again", () => {
    const file: File = { entries: {} };
    const first = client(file);
    first.sync.open({});
    first.drafts.set("env:t", content("hello"));
    first.sync.sync();
    expect(versionsIn(file)).toHaveLength(1);
    // A new edit replaces the version instead of adding one.
    first.drafts.set("env:t", content("hello there"));
    first.sync.sync();
    expect(versionsIn(file)).toHaveLength(1);

    const restarted = client(file, undefined, true);
    restarted.sync.open({});
    expect(restarted.drafts.get("env:t")).toEqual(content("hello there"));
  });

  it("offers a version saved elsewhere, shows it on request and keeps the shown one", () => {
    const file: File = { entries: {} };
    // Two writers of one storage that both opened before either wrote, as two pages do.
    const phone = client(file);
    const other = client(file);
    phone.sync.open({});
    other.sync.open({});
    phone.drafts.set("env:t", content("mine"));
    phone.sync.sync();
    other.drafts.set("env:t", content("theirs"));
    other.sync.sync();
    phone.sync.sync();
    const offered = phone.offered()["env:t"];
    expect(offered?.content).toEqual(content("theirs"));
    expect(phone.sync.showOther("env:t", offered!.id)).toBeNull();
    expect(phone.drafts.get("env:t")).toEqual(content("theirs"));
    // What the composer showed before stays as a version of its own, now offered in turn.
    expect(phone.offered()["env:t"]?.content).toEqual(content("mine"));
    phone.sync.discard("env:t", phone.offered()["env:t"]!.id);
    expect(phone.offered()["env:t"]).toBeUndefined();
  });

  it("saves a send as the message it goes out as, and drops it once settled", () => {
    const file: File = { entries: {} };
    const phone = client(file);
    phone.sync.open({});
    phone.drafts.set("env:t", content("send me"));
    phone.sync.sync();
    const messageId = MessageId.make("m1");
    phone.sync.send("env:t", {
      ...content("send me"),
      sent: { deliveries: [{ messageId }], attempt: "a1", runtimeMode: "full-access" },
    });
    phone.drafts.delete("env:t");
    expect(phone.sync.hasSent(messageId)).toBe(true);
    phone.sync.settleSent(messageId);
    expect(phone.sync.hasSent(messageId)).toBe(false);
    expect(versionsIn(file)).toEqual([]);
  });

  it("erases an environment's drafts in every writer", () => {
    const file: File = { entries: {} };
    const phone = client(file);
    const other = client(file);
    phone.sync.open({});
    other.sync.open({});
    phone.drafts.set("env:t", content("gone"));
    phone.drafts.set("other:t", content("kept"));
    phone.sync.sync();
    other.sync.sync();
    expect(other.drafts.get("env:t")).toEqual(content("gone"));
    // The client clears its own drafts, then erases every writer's versions of them.
    phone.drafts.delete("env:t");
    phone.sync.erase([], "env" as never);
    other.sync.sync();
    expect(other.drafts.has("env:t")).toBe(false);
    expect(other.drafts.get("other:t")).toEqual(content("kept"));
    expect(versionsIn(file)).toHaveLength(1);
  });

  it("saves through the selected composer.drafts history", () => {
    const file: File = { entries: {} };
    const saved: string[] = [];
    const plugin: ComposerDraftHistory = {
      ...defaultHistory,
      saveDraftVersion: (storage, validate, input) => {
        saved.push(input.draftKey);
        return defaultHistory.saveDraftVersion(storage, validate, input);
      },
    };
    const phone = client(file, () => plugin);
    phone.sync.open({});
    phone.drafts.set("env:t", content("through the plugin"));
    phone.sync.sync();
    expect(saved).toEqual(["env:t"]);
    expect(versionsIn(file)).toHaveLength(1);
  });
});
