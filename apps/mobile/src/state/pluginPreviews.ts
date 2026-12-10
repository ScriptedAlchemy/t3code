import { createPluginPreviewEnvironmentAtoms } from "@t3tools/client-runtime/state/pluginPreviews";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  PLUGIN_PREVIEW_MEDIA_PATH,
  type EnvironmentId,
  type PluginPreviewSession,
  type PluginPreviewSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession } from "./session";
import { serverEnvironment } from "./server";

export const pluginPreviewEnvironment = createPluginPreviewEnvironmentAtoms(connectionAtomRuntime);

const EMPTY_SNAPSHOT: PluginPreviewSnapshot = { sessions: [] };

export const pluginPreviewSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    if (get(serverEnvironment.configValueAtom(environmentId))?.pluginPreviews !== true)
      return AsyncResult.initial<PluginPreviewSnapshot>();
    return get(pluginPreviewEnvironment.watch({ environmentId, input: { environmentId } }));
  }).pipe(Atom.setIdleTTL(0)),
);

/** The thread's preview sessions, newest observation last, as the server last reported them. */
export function usePluginPreviewSessions(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<PluginPreviewSession> {
  const result = useAtomValue(pluginPreviewSnapshotAtom(environmentId));
  return AsyncResult.getOrElse(result, () => EMPTY_SNAPSHOT).sessions.filter(
    (session) => session.scope.threadId === threadId,
  );
}

/** How many preview sessions the thread has, which is what decides whether the entry point shows. */
export function usePluginPreviewSessionCount(environmentId: EnvironmentId, threadId: ThreadId) {
  return usePluginPreviewSessions(environmentId, threadId).length;
}

// Hub tickets are single use, so each viewer resolves its own access, as device previews do.
const mediaAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((_viewer: string) =>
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
  ),
);

export const pluginPreviewMediaAccessAtom = mediaAccessAtom;

/** The frame URL for a session, or null while access is still being resolved. */
export function pluginPreviewFrameUrl(
  access: { readonly httpBase: string; readonly query: Readonly<Record<string, string>> } | null,
  input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly sessionId: string;
    readonly incarnation: string;
  },
): string | null {
  if (access === null) return null;
  const query = new URLSearchParams({ ...access.query, ...input }).toString();
  return `${access.httpBase}/frame?${query}`;
}
