import { useAtomValue } from "@effect/atom-react";
import {
  createPluginPreviewEnvironmentAtoms,
  createPluginPreviewMediaAccessAtom,
  createPluginPreviewSnapshotAtom,
  createPluginPreviewViewerAtoms,
  createThreadPluginPreviewSessionsAtom,
} from "@t3tools/client-runtime/state/pluginPreviews";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PluginPreviewSessionInput } from "@t3tools/contracts/pluginPreview";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { platformFetch } from "../platform/globals.ts";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { environmentSession, serverEnvironment } from "./server.ts";

export const pluginPreviewEnvironment = createPluginPreviewEnvironmentAtoms(connectionAtomRuntime);
const snapshotAtom = createPluginPreviewSnapshotAtom(
  pluginPreviewEnvironment,
  serverEnvironment.configValueAtom,
);
const threadSessionsAtom = createThreadPluginPreviewSessionsAtom(snapshotAtom);

export function usePluginPreviewSessions(environmentId: EnvironmentId, threadId: ThreadId) {
  return useAtomValue(threadSessionsAtom(environmentId)(threadId));
}

export function usePluginPreviewSessionCount(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
) {
  return useAtomValue(threadSessionsAtom(environmentId)(threadId), (sessions) => sessions.length);
}

const viewerAtom = createPluginPreviewViewerAtoms({
  sessions: threadSessionsAtom,
  access: createPluginPreviewMediaAccessAtom(
    connectionAtomRuntime,
    environmentSession.preparedConnectionValueAtom,
  ),
  fetchFrame: platformFetch,
  display: ({ bytes }) => ({
    image: new ImageLoader(() => Promise.resolve(bytes.buffer), { allowCaching: false }),
  }),
});

export function usePluginPreviewImage(input: PluginPreviewSessionInput | null) {
  return useAtomValue(viewerAtom(input));
}
