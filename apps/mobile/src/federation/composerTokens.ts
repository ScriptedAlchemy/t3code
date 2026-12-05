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
    !thread ||
    !project ||
    thread.environmentId !== scope.environmentId ||
    thread.id !== scope.threadId ||
    thread.projectId !== scope.projectId ||
    project.environmentId !== scope.environmentId ||
    project.id !== scope.projectId ||
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    project.archivedAt != null ||
    thread.hasPendingUserInput
  )
    return null;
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
  readonly insert: (token: NativeComposerToken) => boolean;
  readonly dispose: () => void;
} {
  let boundScope: ComposerScope | null = null;
  try {
    boundScope = decodeComposerScope(scope);
  } catch {
    // Settings-only pages have no logical composer target.
  }
  const target = boundScope ? readComposerTarget(boundScope) : null;
  let expected = target ? getComposerDraftSnapshot(target.draftKey) : null;
  const readDraftRevision = () =>
    target ? appAtomRegistry.get(composerDraftsAtom)[target.draftKey] : undefined;
  let expectedRevision = readDraftRevision();
  let active = true;
  let inserting = false;
  const isCurrent = () => {
    if (!active || !boundScope || !target || !expected) return false;
    const current = readComposerTarget(boundScope);
    const matches =
      current !== null &&
      current.workspaceRoot === target.workspaceRoot &&
      current.worktreePath === target.worktreePath &&
      readDraftRevision() === expectedRevision;
    if (!matches) active = false;
    return matches;
  };
  // Native draft objects are immutable revisions. Observe changes as well as checking on use:
  // editing then undoing, clearing, or restoring the scope cannot reactivate a stale page.
  const unsubscribeDrafts = target
    ? appAtomRegistry.subscribe(composerDraftsAtom, (drafts) => {
        if (!inserting && drafts[target.draftKey] !== expectedRevision) active = false;
      })
    : () => {};
  const unsubscribeThread = boundScope
    ? appAtomRegistry.subscribe(environmentThreadShells.threadShellAtom(boundScope), () => {
        if (!inserting) isCurrent();
      })
    : () => {};
  const unsubscribeProject = boundScope
    ? appAtomRegistry.subscribe(environmentProjects.projectAtom(boundScope), () => {
        if (!inserting) isCurrent();
      })
    : () => {};
  return Object.freeze({
    get canInsert() {
      return isCurrent();
    },
    insert: (input: NativeComposerToken) => {
      if (!isCurrent() || !target || !expected) return false;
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
      }
    },
    dispose: () => {
      active = false;
      unsubscribeDrafts();
      unsubscribeThread();
      unsubscribeProject();
    },
  });
}
