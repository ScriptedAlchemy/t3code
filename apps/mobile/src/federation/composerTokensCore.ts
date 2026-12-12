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
import type { ComposerDraft, insertComposerDraftContext } from "../state/use-composer-drafts";

const decodeComposerScope = Schema.decodeUnknownSync(
  Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId, threadId: ThreadId }),
);
export type ComposerScope = ReturnType<typeof decodeComposerScope>;

export interface ComposerTokenThread {
  readonly environmentId: string;
  readonly id: string;
  readonly projectId: string;
  readonly worktreePath: string | null;
  readonly archivedAt: unknown;
  readonly deletedAt: unknown;
  readonly hasPendingUserInput: boolean;
}

export interface ComposerTokenProject {
  readonly environmentId: string;
  readonly id: string;
  readonly workspaceRoot: string;
  readonly archivedAt?: unknown;
}

type Unsubscribe = () => void;

/** What a page's composer lease reads and writes; the app binds it to its atom registry and drafts. */
export interface NativeComposerHost {
  readonly newContextId: () => string;
  readonly thread: (scope: ComposerScope) => ComposerTokenThread | null | undefined;
  readonly project: (scope: ComposerScope) => ComposerTokenProject | null | undefined;
  readonly subscribeThread: (scope: ComposerScope, listener: () => void) => Unsubscribe;
  readonly subscribeProject: (scope: ComposerScope, listener: () => void) => Unsubscribe;
  /** Draft objects are immutable revisions, so identity is the revision. */
  readonly draftRevision: (draftKey: string) => unknown;
  readonly subscribeDrafts: (listener: () => void) => Unsubscribe;
  readonly draftsLoaded: () => boolean;
  readonly subscribeDraftsLoaded: (listener: () => void) => Unsubscribe;
  readonly ensureDraftsLoaded: () => void;
  readonly getDraftSnapshot: (draftKey: string) => ComposerDraft;
  readonly insertDraftContext: typeof insertComposerDraftContext;
}

function readComposerTarget(host: NativeComposerHost, scope: ComposerScope) {
  const thread = host.thread(scope);
  const project = host.project(scope);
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

export function createNativeComposerTokenInserterFor(
  host: NativeComposerHost,
  scope: NativePluginScope,
): {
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
  let expected: ReturnType<NativeComposerHost["getDraftSnapshot"]> | undefined;
  const readDraftRevision = () => (target ? host.draftRevision(target.draftKey) : undefined);
  let expectedRevision = readDraftRevision();
  let active = true;
  let inserting = false;
  let available = false;
  const listeners = new Set<() => void>();
  const refresh = () => {
    if (active && boundScope) {
      const current = readComposerTarget(host, boundScope);
      const loaded = host.draftsLoaded();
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
        expected = host.getDraftSnapshot(target.draftKey);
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
  const onChange = () => {
    if (!inserting) refresh();
  };
  // Native draft objects are immutable revisions. Observe changes as well as checking on use:
  // editing then undoing, clearing, or restoring the scope cannot reactivate a stale page.
  const unsubscribers = boundScope
    ? [
        host.subscribeDrafts(onChange),
        host.subscribeDraftsLoaded(onChange),
        host.subscribeThread(boundScope, onChange),
        host.subscribeProject(boundScope, onChange),
      ]
    : [];
  if (boundScope) host.ensureDraftsLoaded();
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
          contextId: ComposerContextId.make(host.newContextId()),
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
        const inserted = host.insertDraftContext(
          target.draftKey,
          { text, context: { version: 1, records: record ? [record] : [] } },
          { text: expected.text, start: expected.text.length, end: expected.text.length },
        );
        if (inserted) {
          expected = host.getDraftSnapshot(target.draftKey);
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
      for (const unsubscribe of unsubscribers) unsubscribe();
      refresh();
      listeners.clear();
    },
  });
}
