import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { NativePluginScope } from "@t3tools/plugin-api/native-release";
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

import { createNativeComposerTokenLease } from "./composerTokenLease";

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

export function createNativeComposerTokenInserter(scope: NativePluginScope) {
  let boundScope: ComposerScope | null = null;
  try {
    boundScope = decodeComposerScope(scope);
  } catch {
    // Settings-only pages have no logical composer target.
  }
  const composerScope = boundScope;
  return createNativeComposerTokenLease({
    readTarget: () => (composerScope ? readComposerTarget(composerScope) : null),
    draftsLoaded: () => appAtomRegistry.get(composerDraftsLoadedAtom),
    readRevision: (key) => appAtomRegistry.get(composerDraftsAtom)[key],
    readSnapshot: getComposerDraftSnapshot,
    insertContext: insertComposerDraftContext,
    contextId: () => ComposerContextId.make(uuidv4()),
    hydrate: () => {
      if (composerScope) ensureComposerDraftsLoaded();
    },
    subscribe: (refresh) => {
      if (!composerScope) return () => {};
      const unsubscribeDrafts = appAtomRegistry.subscribe(composerDraftsAtom, refresh);
      const unsubscribeLoaded = appAtomRegistry.subscribe(composerDraftsLoadedAtom, refresh);
      const unsubscribeThread = appAtomRegistry.subscribe(
        environmentThreadShells.threadShellAtom(composerScope),
        refresh,
      );
      const unsubscribeProject = appAtomRegistry.subscribe(
        environmentProjects.projectAtom(composerScope),
        refresh,
      );
      return () => {
        unsubscribeDrafts();
        unsubscribeLoaded();
        unsubscribeThread();
        unsubscribeProject();
      };
    },
  });
}
