import type { NativePluginScope } from "@t3tools/plugin-api/native-release";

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
import {
  createNativeComposerTokenInserterFor,
  type NativeComposerHost,
} from "./composerTokensCore";

const host: NativeComposerHost = {
  newContextId: uuidv4,
  thread: (scope) =>
    appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({
        environmentId: scope.environmentId,
        threadId: scope.threadId,
      }),
    ),
  project: (scope) =>
    appAtomRegistry.get(
      environmentProjects.projectAtom({
        environmentId: scope.environmentId,
        projectId: scope.projectId,
      }),
    ),
  subscribeThread: (scope, listener) =>
    appAtomRegistry.subscribe(environmentThreadShells.threadShellAtom(scope), listener),
  subscribeProject: (scope, listener) =>
    appAtomRegistry.subscribe(environmentProjects.projectAtom(scope), listener),
  draftRevision: (draftKey) => appAtomRegistry.get(composerDraftsAtom)[draftKey],
  subscribeDrafts: (listener) => appAtomRegistry.subscribe(composerDraftsAtom, listener),
  draftsLoaded: () => appAtomRegistry.get(composerDraftsLoadedAtom),
  subscribeDraftsLoaded: (listener) =>
    appAtomRegistry.subscribe(composerDraftsLoadedAtom, listener),
  ensureDraftsLoaded: ensureComposerDraftsLoaded,
  getDraftSnapshot: getComposerDraftSnapshot,
  insertDraftContext: insertComposerDraftContext,
};

export function createNativeComposerTokenInserter(scope: NativePluginScope) {
  return createNativeComposerTokenInserterFor(host, scope);
}
