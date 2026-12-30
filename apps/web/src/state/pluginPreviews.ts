import { useAtomValue } from "@effect/atom-react";
import {
  createPluginPreviewEnvironmentAtoms,
  createPluginPreviewMediaAccessAtom,
  createPluginPreviewSnapshotAtom,
  createPluginPreviewViewerAtoms,
  createThreadPluginPreviewSessionsAtom,
  EMPTY_PLUGIN_PREVIEW_SNAPSHOT,
} from "@t3tools/client-runtime/state/pluginPreviews";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type PluginPreviewHandle,
  type PluginPreviewSession,
  type PluginPreviewSnapshot,
} from "@t3tools/contracts/pluginPreview";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession } from "./session";
import { serverEnvironment } from "./server";

export const pluginPreviewEnvironment = createPluginPreviewEnvironmentAtoms(connectionAtomRuntime);
const EMPTY_SNAPSHOT_ATOM = Atom.make(AsyncResult.initial<PluginPreviewSnapshot>());
export const pluginPreviewSnapshotAtom = createPluginPreviewSnapshotAtom(
  pluginPreviewEnvironment,
  serverEnvironment.configValueAtom,
);

const threadSessionsAtom = createThreadPluginPreviewSessionsAtom(pluginPreviewSnapshotAtom);

export function usePluginPreviewSessions(threadRef: ScopedThreadRef) {
  return useAtomValue(threadSessionsAtom(threadRef.environmentId)(threadRef.threadId));
}
export function usePluginPreviewSession(
  threadRef: ScopedThreadRef | null,
  target: PluginPreviewHandle | null,
): PluginPreviewSession | null | undefined {
  const result = useAtomValue(
    threadRef === null ? EMPTY_SNAPSHOT_ATOM : pluginPreviewSnapshotAtom(threadRef.environmentId),
  );
  if (AsyncResult.isInitial(result)) return undefined;
  return (
    AsyncResult.getOrElse(result, () => EMPTY_PLUGIN_PREVIEW_SNAPSHOT).sessions.find(
      (session) =>
        session.scope.threadId === threadRef?.threadId &&
        session.sessionId === target?.sessionId &&
        session.incarnation === target?.incarnation,
    ) ?? null
  );
}

const viewerAtom = createPluginPreviewViewerAtoms({
  sessions: threadSessionsAtom,
  access: createPluginPreviewMediaAccessAtom(
    connectionAtomRuntime,
    environmentSession.preparedConnectionValueAtom,
  ),
  display: ({ bytes, contentType }) => {
    const url = URL.createObjectURL(new Blob([bytes], { type: contentType }));
    return { image: url, dispose: () => URL.revokeObjectURL(url) };
  },
});

export function usePluginPreviewImage(
  threadRef: ScopedThreadRef,
  target: PluginPreviewHandle,
  visible: boolean,
) {
  const input = {
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    sessionId: target.sessionId,
    incarnation: target.incarnation,
  };
  const result = useAtomValue(viewerAtom(visible ? input : null));
  return {
    status: result.status,
    url: result.frame?.image ?? null,
    observation: result.frame?.observation ?? null,
  };
}
