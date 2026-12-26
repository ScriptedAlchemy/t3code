import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { ComposerContextId, MentionContextRecord } from "@t3tools/contracts/composerContext";
import {
  decodeNativeComposerToken,
  type NativeComposerToken,
} from "@t3tools/plugin-api/native-release";
import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
} from "@t3tools/shared/composerContextReferences";

import type {
  getComposerDraftSnapshot,
  insertComposerDraftContext,
} from "../state/use-composer-drafts";

interface ComposerTarget {
  readonly draftKey: string;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
}

function workspacePath(input: string): string | null {
  const path = input.replaceAll("\\", "/");
  if (
    path.trim() !== path ||
    path.startsWith("/") ||
    path.startsWith("~") ||
    /[\u0000-\u001f\u007f:]/u.test(path) ||
    path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  )
    return null;
  return path;
}

export function createNativeComposerTokenLease(input: {
  readonly readTarget: () => ComposerTarget | null | undefined;
  readonly draftsLoaded: () => boolean;
  readonly readRevision: (key: string) => unknown;
  readonly readSnapshot: (key: string) => Pick<ReturnType<typeof getComposerDraftSnapshot>, "text">;
  readonly insertContext: typeof insertComposerDraftContext;
  readonly subscribe: (listener: () => void) => () => void;
  readonly hydrate: () => void;
  readonly contextId: () => ComposerContextId;
}) {
  let target: ComposerTarget | undefined;
  let expected: ReturnType<typeof input.readSnapshot> | undefined;
  const readDraftRevision = () => (target ? input.readRevision(target.draftKey) : undefined);
  let expectedRevision = readDraftRevision();
  let active = true;
  let inserting = false;
  let available = false;
  const listeners = new Set<() => void>();
  const refresh = () => {
    if (active) {
      const current = input.readTarget();
      const loaded = input.draftsLoaded();
      if (current === null) active = false;
      else if (target) {
        if (
          !current ||
          !loaded ||
          current.workspaceRoot !== target.workspaceRoot ||
          current.worktreePath !== target.worktreePath ||
          readDraftRevision() !== expectedRevision
        )
          active = false;
      } else if (current && loaded) {
        // A restored route can mount before its shell and persisted draft arrive. Capture once;
        // later edits or scope changes revoke this lease permanently, even if undone.
        target = current;
        expected = input.readSnapshot(target.draftKey);
        expectedRevision = readDraftRevision();
      }
    }
    const next = active && target !== undefined;
    if (next !== available) {
      available = next;
      for (const listener of listeners) listener();
    }
    return available;
  };
  // Native draft objects are immutable revisions. Observe changes as well as checking on use:
  // editing then undoing, clearing, or restoring the scope cannot reactivate a stale page.
  const unsubscribe = input.subscribe(() => {
    if (!inserting) refresh();
  });
  input.hydrate();
  refresh();
  return Object.freeze({
    get canInsert() {
      return available;
    },
    getSnapshot: () => available,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    insert: (candidate: NativeComposerToken) => {
      if (!refresh() || !target || !expected) return false;
      let token: NativeComposerToken;
      try {
        token = decodeNativeComposerToken(candidate, { onExcessProperty: "error" });
      } catch {
        return false;
      }
      let record: MentionContextRecord | null = null;
      if (token.kind === "file") {
        const path = workspacePath(token.path);
        if (path === null) return false;
        record = {
          version: 1,
          kind: "mention",
          contextId: input.contextId(),
          label: sanitizeComposerContextLabel(path, "mention"),
          path,
        };
      }
      const text = record
        ? formatComposerContextReference(record)
        : token.kind === "text"
          ? token.text
          : "";
      const leadingSpace =
        expected.text.length > 0 && !/\s$/.test(expected.text) && !/^\s/.test(text) ? 1 : 0;
      const trailingSpace = /\s$/.test(text) ? 0 : 1;
      if (
        expected.text.length + leadingSpace + text.length + trailingSpace >
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS
      )
        return false;
      // A page may outlive the editor's caret. Append through the native context merger, which
      // retains existing attachments and required/unknown plugin records without preparing them.
      inserting = true;
      try {
        const inserted = input.insertContext(
          target.draftKey,
          { text, context: { version: 1, records: record ? [record] : [] } },
          { text: expected.text, start: expected.text.length, end: expected.text.length },
        );
        if (inserted) {
          expected = input.readSnapshot(target.draftKey);
          expectedRevision = readDraftRevision();
        }
        return inserted;
      } finally {
        inserting = false;
        refresh();
      }
    },
    dispose: () => {
      active = false;
      unsubscribe();
      refresh();
      listeners.clear();
    },
  });
}
