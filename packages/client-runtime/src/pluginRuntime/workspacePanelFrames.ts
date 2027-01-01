import {
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts/auth";
import type { WorkspaceResource } from "@t3tools/plugin-api/activity";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

import { type DeviceHubAccess, withDeviceHubQuery } from "../device/hubAccess.ts";
import {
  avcCodecString,
  isVideoSessionMessage,
  parseSemuPacket,
  scanAccessUnit,
} from "../device/stream.ts";
import { createPreviewStreamClient } from "../preview/serverBrowserStream.ts";
import { executeAtomQuery } from "../state/runtime.ts";

import { featureContributionGeneration } from "./admission.ts";

/**
 * Screens a workspace panel shows reach its runtime page only as finished frames. The host opens
 * the stream with its own credentials; the page never sees an address, a ticket or a control.
 */
export type WorkspaceFrameResource = Extract<WorkspaceResource, { kind: "preview" | "device" }>;

/** The largest frame one bridge message carries, after base64. */
export const WORKSPACE_FRAME_MAX_BYTES = 1_000_000;
/** The longest frame edge the host asks a stream for, as web's panel viewer caps it. */
export const WORKSPACE_FRAME_MAX_EDGE = 1280;
const FRAME_MIMES = ["image/jpeg", "image/png", "image/webp"] as const;
type FrameMime = (typeof FRAME_MIMES)[number];

const FrameData = Schema.String.check(
  Schema.isMaxLength(Math.ceil(WORKSPACE_FRAME_MAX_BYTES / 3) * 4),
);

/** An encoded H.264 access unit in Annex B form, as an Android screen sends it. */
export interface WorkspaceVideoUnit {
  readonly key: boolean;
  readonly data: Uint8Array;
  /** The `avc1.PPCCLL` string of the stream's current sequence parameters. */
  readonly codec: string;
  readonly timestamp: number | null;
}

export const WorkspaceFrameUpdate = Schema.Union([
  Schema.Struct({
    mime: Schema.Literals(FRAME_MIMES),
    data: FrameData,
    /** The host's reference to these bytes, so a capture of the frame attaches it unchanged. */
    frameId: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256))),
  }),
  Schema.Struct({
    codec: Schema.String.check(Schema.isPattern(/^avc1\.[0-9a-fA-F]{6}$/)),
    key: Schema.Boolean,
    data: FrameData,
    timestamp: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
]);
export type WorkspaceFrameUpdate = typeof WorkspaceFrameUpdate.Type;

/** The image type a frame's bytes declare, or null when they are not an image the page draws. */
export function workspaceFrameMime(bytes: Uint8Array): FrameMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  if (
    bytes.length >= 8 &&
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, index) => bytes[index] === byte)
  )
    return "image/png";
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Standard base64, without relying on `btoa` or `Buffer`, which not every host runtime has. */
export function workspaceFrameBase64(bytes: Uint8Array): string {
  let out = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const n = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    out +=
      ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]! + ALPHABET[n & 63]!;
  }
  const rest = bytes.length - index;
  if (rest === 1) {
    const n = bytes[index]! << 16;
    out += `${ALPHABET[n >> 18]!}${ALPHABET[(n >> 12) & 63]!}==`;
  } else if (rest === 2) {
    const n = (bytes[index]! << 16) | (bytes[index + 1]! << 8);
    out += `${ALPHABET[n >> 18]!}${ALPHABET[(n >> 12) & 63]!}${ALPHABET[(n >> 6) & 63]!}=`;
  }
  return out;
}

/** Where a trusted source delivers frames, and how it says the stream is over. */
export interface WorkspaceFrameSink {
  readonly frame: (bytes: Uint8Array) => void;
  /** An encoded video access unit. The relay decides which reach the page. */
  readonly video: (unit: WorkspaceVideoUnit) => void;
  readonly end: (reason: "ended" | "unavailable" | "forbidden") => void;
}

/** What a video source lets the relay ask of it. It never reaches the page. */
export interface WorkspaceFrameControl {
  /** Asks the encoder for a fresh keyframe, after the relay had to drop part of the stream. */
  readonly requestKeyframe: () => void;
}

/** Opens one resource's stream in host code. It stops all work once `signal` aborts. */
export type WorkspaceFrameOpen = (
  resource: WorkspaceFrameResource,
  sink: WorkspaceFrameSink,
  signal: AbortSignal,
  control: (control: WorkspaceFrameControl) => void,
) => void;

export type WorkspaceFrameResult =
  | { readonly ok: true; readonly ended: true }
  | { readonly ok: false; readonly code: "cancelled" | "forbidden" | "unavailable" };

/**
 * Whether a frame may be shown now: `true`, `false` once a grant, scope, release or the resource is
 * gone, or `"waiting"` while the client cannot tell yet, as during a reconnect.
 */
export type WorkspaceFramePermission = boolean | "waiting";

/** Source ends in a row, with no frame sent between, before a relay that waits gives up. */
export const WORKSPACE_FRAME_MAX_REOPENS = 3;

/**
 * Relays one resource's frames to the page, checking grants, release and liveness before each; one
 * frame is in flight and a newer one replaces one waiting. It stops when the page leaves or
 * `permitted` turns false. With a `watch`, a stream lost while reconnecting, or a source that ends
 * early, pauses and reopens at the next notice that finds the resource permitted.
 */
export function relayWorkspaceFrames(input: {
  readonly resource: WorkspaceFrameResource;
  readonly signal: AbortSignal;
  readonly feed: (update: WorkspaceFrameUpdate) => Promise<void>;
  readonly open: WorkspaceFrameOpen;
  readonly permitted: () => WorkspaceFramePermission;
  /** Calls `recheck` whenever the host's grants or the resource's state may have changed. */
  readonly watch?: (recheck: () => void) => () => void;
  /** Holds an image frame's bytes for a later capture; returns its reference, or null. */
  readonly put?: (frame: {
    readonly mimeType: (typeof FRAME_MIMES)[number];
    readonly bytes: Uint8Array;
    readonly capturedAt: string;
  }) => string | null;
}): Promise<WorkspaceFrameResult> {
  if (input.signal.aborted) return Promise.resolve({ ok: false, code: "cancelled" });
  const initial = input.permitted();
  if (initial === false || (initial === "waiting" && !input.watch))
    return Promise.resolve({ ok: false, code: "forbidden" });
  return new Promise((resolve) => {
    type Pending =
      | { readonly kind: "image"; readonly bytes: Uint8Array }
      | { readonly kind: "video"; readonly unit: WorkspaceVideoUnit };
    // Each opened source has its own controller; anything an older one delivers is ignored.
    let source: AbortController | null = null;
    let pending: Pending | null = null;
    let sending = false;
    let done = false;
    let unwatch: (() => void) | undefined;
    let control: WorkspaceFrameControl | null = null;
    // Source ends since the last frame sent, so a dead source cannot reopen without end.
    let reopens = 0;
    // A delta frame decodes only after every frame since its keyframe, so once one is dropped the
    // page gets nothing more until the next keyframe, which the encoder is asked for once.
    let chainBroken = true;
    let keyframeAsked = false;
    const breakChain = () => {
      // A delta still waiting decodes: the chain is whole up to it. Only what follows is lost.
      chainBroken = true;
      if (!keyframeAsked) {
        keyframeAsked = true;
        control?.requestKeyframe();
      }
    };
    const closeSource = () => {
      source?.abort();
      source = null;
      control = null;
      pending = null;
      chainBroken = true;
      keyframeAsked = false;
    };
    const finish = (result: WorkspaceFrameResult) => {
      if (done) return;
      done = true;
      closeSource();
      unwatch?.();
      input.signal.removeEventListener("abort", cancel);
      resolve(result);
    };
    const cancel = () => finish({ ok: false, code: "cancelled" });
    input.signal.addEventListener("abort", cancel, { once: true });
    /** Applies the current permission: ends, pauses or (re)opens the stream. */
    const apply = (permission: WorkspaceFramePermission) => {
      if (done) return false;
      if (permission === false) {
        finish({ ok: false, code: "forbidden" });
        return false;
      }
      if (permission === "waiting") {
        if (!input.watch) finish({ ok: false, code: "forbidden" });
        else closeSource();
        return false;
      }
      if (source === null) openSource();
      return true;
    };
    const pump = async () => {
      if (sending) return;
      sending = true;
      while (!done && pending !== null) {
        const next: Pending = pending;
        pending = null;
        if (!apply(input.permitted())) break;
        let update: WorkspaceFrameUpdate;
        if (next.kind === "image") {
          const mime = workspaceFrameMime(next.bytes);
          if (mime === null) continue;
          const frameId =
            input.put?.({
              mimeType: mime,
              bytes: next.bytes,
              // oxlint-disable-next-line effecttsgo/global-date -- the relay is a plain callback both mobile clients run outside an Effect runtime
              capturedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.now())),
            }) ?? null;
          update = {
            mime,
            data: workspaceFrameBase64(next.bytes),
            ...(frameId === null ? {} : { frameId }),
          };
        } else {
          const { key, data, codec, timestamp } = next.unit;
          update = {
            codec,
            key,
            data: workspaceFrameBase64(data),
            timestamp:
              timestamp !== null && Number.isSafeInteger(timestamp) && timestamp >= 0
                ? timestamp
                : null,
          };
        }
        reopens = 0;
        try {
          await input.feed(update);
        } catch {
          finish({ ok: false, code: "unavailable" });
        }
      }
      sending = false;
    };
    const openSource = () => {
      const current = new AbortController();
      source = current;
      const stale = () => done || source !== current;
      input.open(
        input.resource,
        {
          frame: (bytes) => {
            if (stale() || bytes.length === 0 || bytes.length > WORKSPACE_FRAME_MAX_BYTES) return;
            pending = { kind: "image", bytes };
            void pump();
          },
          video: (unit) => {
            if (stale()) return;
            const usable =
              unit.data.length > 0 &&
              unit.data.length <= WORKSPACE_FRAME_MAX_BYTES &&
              /^avc1\.[0-9a-fA-F]{6}$/.test(unit.codec);
            if (!usable) return breakChain();
            if (unit.key) {
              // A keyframe needs nothing before it, so it replaces whatever still waits.
              chainBroken = false;
              keyframeAsked = false;
              pending = { kind: "video", unit };
            } else if (chainBroken) {
              return breakChain();
            } else if (pending !== null) {
              // One frame waits at most; a second delta behind it cannot be skipped safely.
              return breakChain();
            } else {
              pending = { kind: "video", unit };
            }
            void pump();
          },
          end: (reason) => {
            if (stale()) return;
            if (reason === "ended") return finish({ ok: true, ended: true });
            // A dropped connection often ends the source before the client's state catches up:
            // wait for the next notice, which opens it again if the resource is still permitted.
            if (!input.watch || ++reopens > WORKSPACE_FRAME_MAX_REOPENS)
              return finish({ ok: false, code: reason });
            closeSource();
          },
        },
        current.signal,
        (next) => {
          if (!stale()) control = next;
        },
      );
    };
    unwatch = input.watch?.(() => {
      apply(input.permitted());
    });
    apply(initial);
  });
}

/**
 * Splits an MJPEG multipart body into JPEG frames. Parts are found by their JPEG start and end
 * markers, so a missing or wrong part length cannot misalign them; a part larger than one frame
 * may be is discarded rather than buffered without end.
 */
export function createMjpegFrameParser(onFrame: (jpeg: Uint8Array) => void) {
  let buffer = new Uint8Array(0);
  return (chunk: Uint8Array) => {
    const joined = new Uint8Array(buffer.length + chunk.length);
    joined.set(buffer);
    joined.set(chunk, buffer.length);
    buffer = joined;
    for (;;) {
      let start = -1;
      for (let index = 0; index + 2 < buffer.length; index++)
        if (buffer[index] === 0xff && buffer[index + 1] === 0xd8 && buffer[index + 2] === 0xff) {
          start = index;
          break;
        }
      if (start < 0) {
        buffer = buffer.subarray(Math.max(0, buffer.length - 2));
        return;
      }
      let end = -1;
      for (let index = start + 3; index + 1 < buffer.length; index++)
        if (buffer[index] === 0xff && buffer[index + 1] === 0xd9) {
          end = index + 2;
          break;
        }
      if (end < 0) {
        buffer = buffer.subarray(start);
        if (buffer.length > WORKSPACE_FRAME_MAX_BYTES) buffer = new Uint8Array(0);
        return;
      }
      onFrame(buffer.slice(start, end));
      buffer = buffer.subarray(end);
    }
  };
}

type FrameFetch = (
  url: string,
  init: { readonly signal: AbortSignal; readonly credentials: "include" | "same-origin" },
) => Promise<{
  readonly status: number;
  readonly body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> } } | null;
}>;

/** A passive, capped preview stream: frames only, never control, clipboard or downloads. */
function openPreviewFrames(
  access: DeviceHubAccess,
  resource: Extract<WorkspaceFrameResource, { kind: "preview" }>,
  sink: WorkspaceFrameSink,
  signal: AbortSignal,
) {
  const client = createPreviewStreamClient(
    {
      access,
      threadId: resource.threadId,
      tabId: resource.tabId,
      maxWidth: WORKSPACE_FRAME_MAX_EDGE,
      maxHeight: WORKSPACE_FRAME_MAX_EDGE,
      interactive: false,
    },
    {
      onFrame: (jpeg) => sink.frame(new Uint8Array(jpeg)),
      onViewport: () => {},
      onConnectedChange: () => {},
      onUnauthorized: () => sink.end("forbidden"),
      onGone: () => sink.end("unavailable"),
      onHostSetup: () => sink.end("unavailable"),
      onUnavailable: () => sink.end("unavailable"),
    },
  );
  signal.addEventListener("abort", () => client.stop(), { once: true });
}

type FrameSocket = {
  binaryType: string;
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: { readonly code: number }) => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
};
type FrameSocketConstructor = new (url: string) => FrameSocket;

const OPEN = 1;
const RESET_VIDEO = JSON.stringify({ type: "reset-video", ack: false });

/**
 * An Android emulator's screen as encoded H.264, read in host code from the same socket web's
 * device viewer decodes. The page receives access units only; the ticket, the socket and the
 * encoder's controls stay here.
 */
function openAndroidFrames(
  access: DeviceHubAccess,
  resource: Extract<WorkspaceFrameResource, { kind: "device" }>,
  sink: WorkspaceFrameSink,
  signal: AbortSignal,
  control: (control: WorkspaceFrameControl) => void,
  WebSocket: FrameSocketConstructor,
) {
  const scoped = { ...access, query: { ...access.query, hostId: resource.hostId } };
  const url = withDeviceHubQuery(
    `${access.wsBase}/vendor/serve-emu/ws?device=${encodeURIComponent(resource.deviceId)}&frame-meta=1`,
    scoped,
  );
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  // Each access unit is decodable only with the stream's current sequence parameters.
  let codec: string | null = null;
  const requestKeyframe = () => {
    if (!signal.aborted && socket.readyState === OPEN) socket.send(RESET_VIDEO);
  };
  control({ requestKeyframe });
  let opened = false;
  socket.onopen = () => {
    opened = true;
    requestKeyframe();
  };
  socket.onmessage = ({ data }) => {
    if (signal.aborted) return;
    if (typeof data === "string") {
      // The encoder restarted, often at a new size: the next keyframe carries new parameters.
      if (isVideoSessionMessage(data)) {
        codec = null;
        requestKeyframe();
      }
      return;
    }
    if (!(data instanceof ArrayBuffer)) return;
    const packet = parseSemuPacket(data);
    const scanned = packet.isKey === false ? null : scanAccessUnit(packet.data);
    if (scanned?.sps) codec = avcCodecString(scanned.sps);
    if (codec === null) return;
    sink.video({
      key: packet.isKey ?? scanned?.isKey ?? false,
      data: packet.data,
      codec,
      timestamp: packet.timestamp,
    });
  };
  socket.onerror = () => socket.close();
  socket.onclose = ({ code }) => {
    if (signal.aborted) return;
    // As web's device viewer reads a refused socket: a policy close, or none before it opened.
    const refused =
      code === 1008 ||
      code === 4401 ||
      (code === 1006 && !opened && Boolean(access.query.wsTicket));
    sink.end(refused ? "forbidden" : "unavailable");
  };
  signal.addEventListener("abort", () => socket.close(), { once: true });
}

/** An iOS simulator's MJPEG frames, as web's viewer falls back to them. */
async function openDeviceFrames(
  access: DeviceHubAccess,
  resource: Extract<WorkspaceFrameResource, { kind: "device" }>,
  sink: WorkspaceFrameSink,
  signal: AbortSignal,
  fetch: FrameFetch,
) {
  const scoped = { ...access, query: { ...access.query, hostId: resource.hostId } };
  const url = withDeviceHubQuery(
    `${access.httpBase}/vendor/serve-sim/helper/${encodeURIComponent(resource.deviceId)}/stream.mjpeg`,
    scoped,
  );
  try {
    const response = await fetch(url, {
      signal,
      credentials: access.credentials ? "include" : "same-origin",
    });
    if (response.status === 401 || response.status === 403) return sink.end("forbidden");
    if (response.status !== 200 || response.body === null) return sink.end("unavailable");
    const reader = response.body.getReader();
    const parse = createMjpegFrameParser(sink.frame);
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) return sink.end("ended");
      if (value) parse(value);
    }
  } catch {
    if (!signal.aborted) sink.end("unavailable");
  }
}

/**
 * Opens preview and device frames with the client's own stream access, read from its access atoms
 * in host code. The access never leaves this function.
 */
function createWorkspaceFrameOpener<E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly previewAccess: (
    environmentId: string,
  ) => Atom.Atom<AsyncResult.AsyncResult<DeviceHubAccess, E>>;
  /** Hub tickets are single use, so each stream asks as its own viewer. */
  readonly deviceAccess: (
    environmentId: string,
    viewer: string,
  ) => Atom.Atom<AsyncResult.AsyncResult<DeviceHubAccess, E>>;
  readonly fetch: FrameFetch;
  /** The host's own WebSocket; Android screens stream over it. */
  readonly WebSocket?: FrameSocketConstructor;
}): WorkspaceFrameOpen {
  let viewers = 0;
  return (resource, sink, signal, control) => {
    const atom =
      resource.kind === "preview"
        ? input.previewAccess(resource.environmentId)
        : input.deviceAccess(resource.environmentId, `workspace-panel:${viewers++}`);
    void executeAtomQuery(input.registry, atom, { signal, reportFailure: false }).then((result) => {
      if (signal.aborted) return;
      if (result._tag !== "Success") return sink.end("unavailable");
      if (resource.kind === "preview") openPreviewFrames(result.value, resource, sink, signal);
      else if (resource.platform === "ios")
        void openDeviceFrames(result.value, resource, sink, signal, input.fetch);
      else {
        const socket =
          input.WebSocket ?? (globalThis.WebSocket as unknown as FrameSocketConstructor);
        openAndroidFrames(result.value, resource, sink, signal, control, socket);
      }
    });
  };
}

/** Whether the resource is still open where the client last listed it. */
function workspaceFrameResourceLive(
  resource: WorkspaceFrameResource,
  state: {
    readonly previewTabIds: (threadId: string) => ReadonlyArray<string>;
    readonly deviceSessions: ReadonlyArray<{
      readonly threadId: string;
      readonly hostId: string;
      readonly deviceId: string;
      readonly platform: string;
    }>;
  },
): boolean {
  if (resource.kind === "preview")
    return state.previewTabIds(resource.threadId).includes(resource.tabId);
  return state.deviceSessions.some(
    (session) =>
      session.threadId === resource.threadId &&
      session.hostId === resource.hostId &&
      session.deviceId === resource.deviceId &&
      session.platform === resource.platform,
  );
}

type Config = Parameters<typeof featureContributionGeneration>[0];

/**
 * A client's frame relay for one panel's release: its trusted opener, and the checks a frame must
 * pass when it is sent. A frame is shown only while the session may read screens, this environment
 * still runs the panel's release, and the preview tab or device session is still open.
 */
export function createWorkspaceFramesBinding<E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly previewAccess: (
    environmentId: string,
  ) => Atom.Atom<AsyncResult.AsyncResult<DeviceHubAccess, E>>;
  readonly deviceAccess: (
    environmentId: string,
    viewer: string,
  ) => Atom.Atom<AsyncResult.AsyncResult<DeviceHubAccess, E>>;
  readonly fetch: FrameFetch;
  readonly WebSocket?: FrameSocketConstructor;
  readonly session: (
    environmentId: string,
  ) => Atom.Atom<AsyncResult.AsyncResult<SessionGrantInput | null, unknown>>;
  readonly config: (environmentId: string) => Atom.Atom<Config>;
  readonly previewTabs: (
    environmentId: string,
    threadId: string,
  ) => Atom.Atom<{ readonly tabs: ReadonlyArray<{ readonly tabId: string }> }>;
  readonly deviceState: (environmentId: string) => Atom.Atom<
    AsyncResult.AsyncResult<
      {
        readonly sessions: ReadonlyArray<{
          readonly threadId: string;
          readonly hostId: string;
          readonly deviceId: string;
          readonly platform: string;
        }>;
      },
      unknown
    >
  >;
}) {
  const { registry } = input;
  const open = createWorkspaceFrameOpener(input);
  return (
    environmentId: string,
    release: { readonly pluginId: string; readonly releaseId: string },
  ) => {
    const live = (resource: WorkspaceFrameResource): Atom.Atom<unknown> =>
      resource.kind === "preview"
        ? input.previewTabs(environmentId, resource.threadId)
        : input.deviceState(environmentId);
    const permitted = (resource: WorkspaceFrameResource): WorkspaceFramePermission => {
      if (resource.environmentId !== environmentId) return false;
      // A session or device list with no value yet, as while reconnecting, is not a refusal.
      const sessionResult = AsyncResult.value(registry.get(input.session(environmentId)));
      if (Option.isNone(sessionResult)) return "waiting";
      const session = sessionResult.value;
      if (session === null || !sessionGrantsScope(session, AuthOrchestrationReadScope))
        return false;
      if (
        featureContributionGeneration(
          registry.get(input.config(environmentId)),
          environmentId,
          release,
        ) === null
      )
        return false;
      const devices =
        resource.kind === "device"
          ? AsyncResult.value(registry.get(input.deviceState(environmentId)))
          : Option.none();
      if (resource.kind === "device" && Option.isNone(devices)) return "waiting";
      return workspaceFrameResourceLive(resource, {
        previewTabIds: (threadId) =>
          registry.get(input.previewTabs(environmentId, threadId)).tabs.map(({ tabId }) => tabId),
        deviceSessions: Option.match(devices, { onNone: () => [], onSome: (d) => d.sessions }),
      });
    };
    const watch = (resource: WorkspaceFrameResource, recheck: () => void) => {
      const stops = [
        registry.subscribe(input.session(environmentId), recheck),
        registry.subscribe(input.config(environmentId), recheck),
        registry.subscribe(live(resource), recheck),
      ];
      return () => {
        for (const stop of stops) stop();
      };
    };
    return { open, permitted, watch };
  };
}
