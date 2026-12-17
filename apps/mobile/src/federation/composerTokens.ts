import {
  ComposerContextId,
  EnvironmentId,
  ProjectId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  type MentionContextRecord,
} from "@t3tools/contracts";
import {
  decodeNativeComposerToken,
  type NativeComposerToken,
  type NativePluginScope,
} from "@t3tools/plugin-api/native-release";
import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
} from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";

import { scopedThreadKey } from "../lib/scopedEntities";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import {
  composerDraftsAtom,
  composerDraftsLoadedAtom,
  ensureComposerDraftsLoaded,
  getComposerDraftSnapshot,
  insertComposerDraftContext,
} from "../state/use-composer-drafts";

const decodeComposerScope = Schema.decodeUnknownSync(
  Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId, threadId: ThreadId }),
);
type ComposerScope = ReturnType<typeof decodeComposerScope>;

function readComposerTarget(scope: ComposerScope) {
  const thread = appAtomRegistry.get(
    environmentThreadShells.threadShellAtom({
      environmentId: scope.environmentId,
      threadId: scope.threadId,
    }),
  );
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({
      environmentId: scope.environmentId,
      projectId: scope.projectId,
    }),
  );
  if (
    (thread &&
      (thread.environmentId !== scope.environmentId ||
        thread.id !== scope.threadId ||
        thread.projectId !== scope.projectId ||
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        thread.hasPendingUserInput)) ||
    (project &&
      (project.environmentId !== scope.environmentId ||
        project.id !== scope.projectId ||
        project.archivedAt != null))
  )
    return null;
  if (!thread || !project) return undefined;
  return {
    draftKey: scopedThreadKey(scope.environmentId, scope.threadId),
    workspaceRoot: project.workspaceRoot,
    worktreePath: thread.worktreePath,
  };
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

export function createNativeComposerTokenInserter(scope: NativePluginScope): {
  readonly canInsert: boolean;
  readonly getSnapshot: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly insert: (token: NativeComposerToken) => boolean;
  readonly dispose: () => void;
} {
  let boundScope: ComposerScope | null = null;
  try {
    boundScope = decodeComposerScope(scope);
  } catch {
    // Settings-only pages have no logical composer target.
  }
  let target: NonNullable<ReturnType<typeof readComposerTarget>> | undefined;
  let expected: ReturnType<typeof getComposerDraftSnapshot> | undefined;
  const readDraftRevision = () =>
    target ? appAtomRegistry.get(composerDraftsAtom)[target.draftKey] : undefined;
  let expectedRevision = readDraftRevision();
  let active = true;
  let inserting = false;
  let available = false;
  const listeners = new Set<() => void>();
  const refresh = () => {
    if (active && boundScope) {
      const current = readComposerTarget(boundScope);
      const loaded = appAtomRegistry.get(composerDraftsLoadedAtom);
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
        expected = getComposerDraftSnapshot(target.draftKey);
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
  const unsubscribeDrafts = boundScope
    ? appAtomRegistry.subscribe(composerDraftsAtom, () => {
        if (!inserting) refresh();
      })
    : () => {};
  const unsubscribeLoaded = boundScope
    ? appAtomRegistry.subscribe(composerDraftsLoadedAtom, () => {
        if (!inserting) refresh();
      })
    : () => {};
  const unsubscribeThread = boundScope
    ? appAtomRegistry.subscribe(environmentThreadShells.threadShellAtom(boundScope), () => {
        if (!inserting) refresh();
      })
    : () => {};
  const unsubscribeProject = boundScope
    ? appAtomRegistry.subscribe(environmentProjects.projectAtom(boundScope), () => {
        if (!inserting) refresh();
      })
    : () => {};
  if (boundScope) ensureComposerDraftsLoaded();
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
    insert: (input: NativeComposerToken) => {
      if (!refresh() || !target || !expected) return false;
      let token: NativeComposerToken;
      try {
        token = decodeNativeComposerToken(input, { onExcessProperty: "error" });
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
          contextId: ComposerContextId.make(uuidv4()),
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
        const inserted = insertComposerDraftContext(
          target.draftKey,
          { text, context: { version: 1, records: record ? [record] : [] } },
          { text: expected.text, start: expected.text.length, end: expected.text.length },
        );
        if (inserted) {
          expected = getComposerDraftSnapshot(target.draftKey);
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
      unsubscribeDrafts();
      unsubscribeLoaded();
      unsubscribeThread();
      unsubscribeProject();
      refresh();
      listeners.clear();
    },
  });
}
