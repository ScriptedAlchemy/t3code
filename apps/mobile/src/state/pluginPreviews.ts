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
import * as Schema from "effect/Schema";
import { fetch } from "expo/fetch";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession } from "./session";
import { serverEnvironment } from "./server";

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

const encodeBase64 = Schema.encodeSync(Schema.Uint8ArrayFromBase64);
const viewerAtom = createPluginPreviewViewerAtoms({
  sessions: threadSessionsAtom,
  access: createPluginPreviewMediaAccessAtom(
    connectionAtomRuntime,
    environmentSession.preparedConnectionValueAtom,
  ),
  fetchFrame: (url, init) => fetch(url, init),
  display: ({ bytes, contentType }) => ({
    image: `data:${contentType};base64,${encodeBase64(bytes)}`,
  }),
});

export function usePluginPreviewImage(input: PluginPreviewSessionInput | null) {
  return useAtomValue(viewerAtom(input));
}
