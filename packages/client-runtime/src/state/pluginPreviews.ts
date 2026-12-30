import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PLUGIN_PREVIEW_MEDIA_PATH,
  PluginPreviewSessionInput,
  type PluginPreviewObservation,
  type PluginPreviewSnapshot,
  type PluginPreviewSession,
} from "@t3tools/contracts/pluginPreview";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as HttpClient from "effect/http/HttpClient";
import type { PreparedConnection } from "../connection/model.ts";
import { resolveDeviceHubAccess } from "./deviceHubAccess.ts";
import * as Schema from "effect/Schema";
import {
  createPluginPreviewImageClient,
  type PluginPreviewImageFrame,
  type PluginPreviewImageStatus,
} from "../preview/pluginPreviewImage.ts";
import type { DeviceHubAccess } from "../device/hubAccess.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createPluginPreviewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    watch: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:plugin-preview:watch",
      tag: WS_METHODS.pluginsPreviewWatch,
      idleTtlMs: 0,
    }),
    click: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-preview:click",
      tag: WS_METHODS.pluginsPreviewClick,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-preview:stop",
      tag: WS_METHODS.pluginsPreviewStop,
    }),
  };
}

export const EMPTY_PLUGIN_PREVIEW_SNAPSHOT: PluginPreviewSnapshot = { sessions: [] };

export function createPluginPreviewSnapshotAtom(
  previews: ReturnType<typeof createPluginPreviewEnvironmentAtoms>,
  config: (environmentId: EnvironmentId) => Atom.Atom<{ readonly pluginPreviews?: boolean } | null>,
) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      if (get(config(environmentId))?.pluginPreviews !== true)
        return AsyncResult.initial<PluginPreviewSnapshot>();
      return get(previews.watch({ environmentId, input: { environmentId } }));
    }).pipe(Atom.setIdleTTL(0)),
  );
}

/** The live sessions of a thread. The server also keeps finished ones, for a viewer that reconnects. */
export function createThreadPluginPreviewSessionsAtom(
  snapshot: ReturnType<typeof createPluginPreviewSnapshotAtom>,
) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.family((threadId: ThreadId | null) =>
      Atom.make((get) =>
        threadId === null
          ? EMPTY_PLUGIN_PREVIEW_SNAPSHOT.sessions
          : AsyncResult.getOrElse(
              get(snapshot(environmentId)),
              () => EMPTY_PLUGIN_PREVIEW_SNAPSHOT,
            ).sessions.filter(
              (session) => session.scope.threadId === threadId && session.status === "active",
            ),
      ).pipe(
        Atom.setIdleTTL(0),
        Atom.withEquality<ReadonlyArray<PluginPreviewSession>>(
          (a, b) => a.length === b.length && a.every((session, index) => session === b[index]),
        ),
      ),
    ),
  );
}

const decodeSessionInput = Schema.decodeUnknownSync(PluginPreviewSessionInput);

export interface PluginPreviewViewerState<T> {
  readonly frame: { readonly image: T; readonly observation: PluginPreviewObservation } | null;
  readonly status: PluginPreviewImageStatus;
}

export function createPluginPreviewMediaAccessAtom<R, E>(
  runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>,
  connection: (environmentId: EnvironmentId) => Atom.Atom<Option.Option<PreparedConnection>>,
) {
  return Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom((get) => {
        const prepared = Option.getOrNull(get(connection(environmentId)));
        return prepared === null
          ? Effect.never
          : resolveDeviceHubAccess({ prepared, hubBasePath: PLUGIN_PREVIEW_MEDIA_PATH });
      })
      .pipe(Atom.setIdleTTL(0)),
  );
}

export function pluginPreviewInput(session: PluginPreviewSession): PluginPreviewSessionInput {
  const { environmentId, threadId } = session.scope;
  return {
    environmentId,
    threadId,
    sessionId: session.sessionId,
    incarnation: session.incarnation,
  };
}

export function latestAgentPreview(sessions: ReadonlyArray<PluginPreviewSession>) {
  let latest: PluginPreviewSession | undefined;
  for (const session of sessions) {
    if (
      session.agentView &&
      session.observation &&
      session.status === "active" &&
      (!latest?.observation || session.observation.capturedAt >= latest.observation.capturedAt)
    )
      latest = session;
  }
  return latest;
}

export function agentPreviewPoint(
  session: PluginPreviewSession | null | undefined,
  observation: PluginPreviewObservation | null,
  containerAspect?: number,
) {
  const point = session?.agentView?.click;
  if (!point || !observation || session.observation?.mediaId !== observation.mediaId) return null;
  const aspect = observation.width / observation.height;
  const ratio = aspect / (containerAspect ?? aspect);
  return {
    left: `${50 + (point.x - 0.5) * Math.min(1, ratio) * 100}%`,
    top: `${50 + (point.y - 0.5) * Math.min(1, 1 / ratio) * 100}%`,
  } as const;
}

export function createPluginPreviewViewerAtoms<T>(options: {
  readonly sessions?: ReturnType<typeof createThreadPluginPreviewSessionsAtom>;
  readonly access: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<DeviceHubAccess, unknown>>;
  readonly display: (frame: PluginPreviewImageFrame) => {
    readonly image: T;
    readonly dispose?: () => void;
  };
  readonly fetchFrame?: (url: string, init: RequestInit) => Promise<Response>;
}) {
  const empty: PluginPreviewViewerState<T> = { frame: null, status: "connecting" };
  const idle = Atom.make(empty);
  const refreshing = new WeakSet<DeviceHubAccess>();
  const viewer = Atom.family((key: string) =>
    Atom.make((get): PluginPreviewViewerState<T> => {
      const input = decodeSessionInput(JSON.parse(key));
      const accessAtom = options.access(input.environmentId);
      let state = empty;
      let client: ReturnType<typeof createPluginPreviewImageClient> | undefined;
      let dispose: (() => void) | undefined;
      let retried = false;
      const sessions = options.sessions?.(input.environmentId)(input.threadId);
      const sessionFor = (list: ReadonlyArray<PluginPreviewSession>) =>
        list.find(
          (session) =>
            session.sessionId === input.sessionId && session.incarnation === input.incarnation,
        );
      const session = sessions && sessionFor(get.once(sessions));
      if (sessions && session?.agentView) {
        let mediaId = session.observation?.mediaId;
        get.subscribe(sessions, (list) => {
          const next = sessionFor(list)?.observation?.mediaId;
          if (!next || next === mediaId) return;
          mediaId = next;
          if (state.frame?.observation.mediaId !== next) client?.refresh();
        });
      }
      const clearFrame = () => {
        dispose?.();
        dispose = undefined;
      };
      const update = (next: PluginPreviewViewerState<T>) => {
        state = next;
        get.setSelf(next);
      };
      const connect = (access: AsyncResult.AsyncResult<DeviceHubAccess, unknown>) => {
        client?.stop();
        clearFrame();
        state = empty;
        if (access.waiting || !AsyncResult.isSuccess(access)) {
          update({
            ...empty,
            status: AsyncResult.isFailure(access) ? "disconnected" : "connecting",
          });
          return;
        }
        client = createPluginPreviewImageClient({
          input,
          access: access.value,
          followAgent: session?.agentView !== undefined,
          ...(options.fetchFrame ? { fetchFrame: options.fetchFrame } : {}),
          onFrame: (frame) => {
            retried = false;
            if (state.frame?.observation.mediaId === frame.observation.mediaId) return;
            const previous = dispose;
            const rendered = options.display(frame);
            dispose = rendered.dispose;
            update({
              frame: { image: rendered.image, observation: frame.observation },
              status: "live",
            });
            previous?.();
          },
          onStatus: (status) => {
            if (status === "connecting" || status === "forbidden" || status === "ended") {
              clearFrame();
              update({ frame: null, status });
            } else if (state.status !== status) {
              update({ ...state, status });
            }
          },
          onUnauthorized: () => {
            if (retried || access.value.credentials) return;
            retried = true;
            if (refreshing.has(access.value)) return;
            refreshing.add(access.value);
            get.refresh(accessAtom);
          },
        });
      };
      get.addFinalizer(() => {
        client?.stop();
        clearFrame();
      });
      get.subscribe(accessAtom, connect);
      connect(get.once(accessAtom));
      return state;
    }).pipe(Atom.setIdleTTL(0)),
  );
  return (input: PluginPreviewSessionInput | null) =>
    input === null ? idle : viewer(JSON.stringify(input));
}
