import { useAtomValue } from "@effect/atom-react";
import {
  createPluginPreviewEnvironmentAtoms,
  createPluginPreviewSnapshotAtom,
  createPluginPreviewViewerAtoms,
  EMPTY_PLUGIN_PREVIEW_SNAPSHOT,
} from "@t3tools/client-runtime/state/pluginPreviews";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  PLUGIN_PREVIEW_MEDIA_PATH,
  type PluginPreviewHandle,
  type PluginPreviewSession,
  type PluginPreviewSnapshot,
} from "@t3tools/contracts/pluginPreview";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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

export function usePluginPreviewSessions(
  threadRef: ScopedThreadRef,
): ReadonlyArray<PluginPreviewSession> {
  const result = useAtomValue(pluginPreviewSnapshotAtom(threadRef.environmentId));
  return AsyncResult.getOrElse(result, () => EMPTY_PLUGIN_PREVIEW_SNAPSHOT).sessions.filter(
    (session) => session.scope.threadId === threadRef.threadId,
  );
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

const mediaAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      return prepared === null
        ? Effect.never
        : resolveDeviceHubAccess({ prepared, hubBasePath: PLUGIN_PREVIEW_MEDIA_PATH });
    })
    .pipe(Atom.setIdleTTL(0)),
);

const viewerAtom = createPluginPreviewViewerAtoms({
  access: mediaAccessAtom,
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
