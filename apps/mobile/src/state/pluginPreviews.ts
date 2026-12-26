import { useAtomValue } from "@effect/atom-react";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  createPluginPreviewEnvironmentAtoms,
  createPluginPreviewSnapshotAtom,
  createPluginPreviewViewerAtoms,
  createThreadPluginPreviewSessionsAtom,
} from "@t3tools/client-runtime/state/pluginPreviews";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PLUGIN_PREVIEW_MEDIA_PATH,
  type PluginPreviewSessionInput,
} from "@t3tools/contracts/pluginPreview";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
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

const encodeBase64 = Schema.encodeSync(Schema.Uint8ArrayFromBase64);
const viewerAtom = createPluginPreviewViewerAtoms({
  access: mediaAccessAtom,
  fetchFrame: (url, init) => fetch(url, init),
  display: ({ bytes, contentType }) => ({
    image: `data:${contentType};base64,${encodeBase64(bytes)}`,
  }),
});

export function usePluginPreviewImage(input: PluginPreviewSessionInput | null) {
  return useAtomValue(viewerAtom(input));
}
