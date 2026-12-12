import { useAtomValue } from "@effect/atom-react";
import { createPluginPreviewEnvironmentAtoms } from "@t3tools/client-runtime/state/pluginPreviews";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  createPluginPreviewImageClient,
  type PluginPreviewImageStatus,
} from "@t3tools/client-runtime/preview/plugin-preview-image";
import {
  PLUGIN_PREVIEW_MEDIA_PATH,
  PluginPreviewSessionInput,
  type EnvironmentId,
  type PluginPreviewHandle,
  type PluginPreviewObservation,
  type PluginPreviewSession,
  type PluginPreviewSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";
import { serverEnvironment } from "./server";

export const pluginPreviewEnvironment = createPluginPreviewEnvironmentAtoms(connectionAtomRuntime);
const EMPTY_SNAPSHOT: PluginPreviewSnapshot = { sessions: [] };
const EMPTY_SNAPSHOT_ATOM = Atom.make(AsyncResult.initial<PluginPreviewSnapshot>());
export const pluginPreviewSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    if (get(serverEnvironment.configValueAtom(environmentId))?.pluginPreviews !== true)
      return AsyncResult.initial<PluginPreviewSnapshot>();
    return get(pluginPreviewEnvironment.watch({ environmentId, input: { environmentId } }));
  }).pipe(Atom.setIdleTTL(0)),
);

export function usePluginPreviewSessions(
  threadRef: ScopedThreadRef,
): ReadonlyArray<PluginPreviewSession> {
  const result = useAtomValue(pluginPreviewSnapshotAtom(threadRef.environmentId));
  return AsyncResult.getOrElse(result, () => EMPTY_SNAPSHOT).sessions.filter(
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
    AsyncResult.getOrElse(result, () => EMPTY_SNAPSHOT).sessions.find(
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

export interface PluginPreviewImageState {
  readonly url: string | null;
  readonly observation: PluginPreviewObservation | null;
  readonly status: PluginPreviewImageStatus;
}
const EMPTY_IMAGE: PluginPreviewImageState = { url: null, observation: null, status: "connecting" };
const EMPTY_IMAGE_ATOM = Atom.make(EMPTY_IMAGE);
const decodeSessionInput = Schema.decodeUnknownSync(PluginPreviewSessionInput);
const imageAtom = Atom.family((key: string) =>
  Atom.make((get): PluginPreviewImageState => {
    const input = decodeSessionInput(JSON.parse(key));
    const access = get(mediaAccessAtom(input.environmentId));
    if (access.waiting || !AsyncResult.isSuccess(access))
      return {
        ...EMPTY_IMAGE,
        status: AsyncResult.isFailure(access) ? "disconnected" : "connecting",
      };
    let state = EMPTY_IMAGE;
    const client = createPluginPreviewImageClient({
      access: access.value,
      input,
      onFrame: ({ blob, observation }) => {
        const previous = state.url;
        state = { url: URL.createObjectURL(blob), observation, status: "live" };
        get.setSelf(state);
        if (previous !== null) URL.revokeObjectURL(previous);
      },
      onStatus: (status) => {
        state = { ...state, status };
        get.setSelf(state);
      },
      onUnauthorized: () => appAtomRegistry.refresh(mediaAccessAtom(input.environmentId)),
    });
    get.addFinalizer(() => {
      client.stop();
      if (state.url !== null) URL.revokeObjectURL(state.url);
    });
    return state;
  }).pipe(Atom.setIdleTTL(0)),
);

export function usePluginPreviewImage(
  threadRef: ScopedThreadRef,
  target: PluginPreviewHandle,
  visible: boolean,
): PluginPreviewImageState {
  const input = {
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    sessionId: target.sessionId,
    incarnation: target.incarnation,
  };
  return useAtomValue(visible ? imageAtom(JSON.stringify(input)) : EMPTY_IMAGE_ATOM);
}
