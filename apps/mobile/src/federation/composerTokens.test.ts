import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { expect, it } from "@rstest/core";

import { createNativeComposerTokenLease } from "./composerTokenLease";

const key = "env:thread";
const otherKey = "env:other";
const original = { text: "Retained draft" };
const other = { text: "Unrelated draft" };
const scope = { draftKey: key, workspaceRoot: "/repo", worktreePath: "/worktree" };

function fixture(initiallyLoaded: boolean, accept = () => true) {
  let loaded = initiallyLoaded;
  let target: typeof scope | null | undefined = initiallyLoaded ? scope : undefined;
  const listeners = new Set<() => void>();
  const drafts = new Map([
    [key, original],
    [otherKey, other],
  ]);
  const update = () => listeners.forEach((listener) => listener());
  const writes: Array<
    Parameters<Parameters<typeof createNativeComposerTokenLease>[0]["insertContext"]>
  > = [];
  const lease = createNativeComposerTokenLease({
    readTarget: () => target,
    draftsLoaded: () => loaded,
    readRevision: (id) => drafts.get(id),
    readSnapshot: (id) => drafts.get(id) ?? { text: "" },
    insertContext: (...args) => {
      if (!accept()) return false;
      writes.push(args);
      const [id, content] = args;
      drafts.set(id, { text: `${drafts.get(id)?.text} ${content.text} ` });
      update();
      return true;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    hydrate: () => {},
    contextId: () => ComposerContextId.make("native-token"),
  });
  return {
    lease,
    drafts,
    writes,
    listeners,
    hydrate: () => {
      loaded = true;
      target = scope;
      update();
    },
    setTarget: (value: typeof scope | null) => {
      target = value;
      update();
    },
    setDraft: (id: string, draft: typeof original) => {
      drafts.set(id, draft);
      update();
    },
  };
}

it("keeps the draft lease usable after the host refuses an insertion", () => {
  let allowed = false;
  const host = fixture(true, () => allowed);
  expect(host.lease.insert({ kind: "text", text: "Blocked" })).toBe(false);
  expect(host.drafts.get(key)).toEqual(original);
  allowed = true;
  expect(host.lease.canInsert).toBe(true);
  expect(host.lease.insert({ kind: "text", text: "Accepted" })).toBe(true);
  expect(host.writes).toHaveLength(1);
  host.lease.dispose();
});

it("binds a restored page after hydration and inserts native text and semantic file tokens into that exact draft", () => {
  const host = fixture(false);
  expect(host.lease.insert({ kind: "text", text: "Too early" })).toBe(false);
  host.hydrate();
  expect(host.lease.insert({ kind: "text", text: "Review" })).toBe(true);
  expect(host.lease.insert({ kind: "file", path: "../secret" })).toBe(false);
  expect(host.lease.insert({ kind: "file", path: "README.md" })).toBe(true);
  expect(host.writes).toEqual([
    [
      key,
      { text: "Review", context: { version: 1, records: [] } },
      { text: original.text, start: original.text.length, end: original.text.length },
    ],
    [
      key,
      {
        text: "[README.md](t3-context://v1/mention/native-token)",
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "mention",
              contextId: "native-token",
              label: "README.md",
              path: "README.md",
            },
          ],
        },
      },
      { text: "Retained draft Review ", start: 22, end: 22 },
    ],
  ]);
  expect(host.drafts.get(otherKey)).toBe(other);
  host.lease.dispose();
});

it("permanently revokes stale leases after an edit or scope replacement, even if undone", () => {
  const edit = fixture(true);
  edit.setDraft(otherKey, { text: "Different unrelated draft" });
  expect(edit.lease.canInsert).toBe(true);
  edit.setDraft(key, { text: original.text });
  edit.setDraft(key, original);
  expect(edit.lease.insert({ kind: "text", text: "Stale edit" })).toBe(false);
  expect(edit.writes).toHaveLength(0);
  edit.lease.dispose();

  const moved = fixture(true);
  moved.setTarget({ ...scope, worktreePath: "/new-worktree" });
  moved.setTarget(scope);
  expect(moved.lease.insert({ kind: "text", text: "Stale scope" })).toBe(false);
  expect(moved.writes).toHaveLength(0);
  moved.lease.dispose();
});

it("releases observation when a page closes before draft hydration", () => {
  const host = fixture(false);
  expect(host.listeners.size).toBe(1);
  host.lease.dispose();
  expect(host.listeners.size).toBe(0);
  host.hydrate();
  expect(host.lease.insert({ kind: "file", path: "README.md" })).toBe(false);
  expect(host.writes).toHaveLength(0);
});
