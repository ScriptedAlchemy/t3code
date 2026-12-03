import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";

import type { WorkspaceImageCapture } from "./workspaceObservations";

export interface WorkspaceMediaEvents {
  readonly onFrame: () => void;
  readonly onStatus: (status: "connecting" | "live" | "disconnected" | "unavailable") => void;
  readonly onUnauthorized: (refreshAccess: () => void) => void;
}

/** The host owns this observer; its cleanup cannot close or control the agent's session. */
export type WorkspaceMediaSource = (
  canvas: HTMLCanvasElement,
  events: WorkspaceMediaEvents,
) => () => void;

export interface WorkspaceMediaSnapshot {
  readonly status: "connecting" | "live" | "paused" | "disconnected" | "unavailable";
  readonly hasFrame: boolean;
  readonly image: WorkspaceImageCapture | null;
  readonly captureFailed: boolean;
  readonly label: string;
}

export function createWorkspaceMediaSession(
  source: WorkspaceMediaSource,
  initialLabel: string,
  readLabel: () => string,
) {
  const canvas = document.createElement("canvas");
  canvas.className = "block h-full w-full object-contain";
  let active = false;
  let live = false;
  let stopSource: (() => void) | null = null;
  let sourceGeneration = 0;
  let captureGeneration = 0;
  let capturing = false;
  let lastFrameAt = 0;
  let currentSourceKey: string | null = null;
  let accessRefusals = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let snapshot: WorkspaceMediaSnapshot = {
    status: "connecting",
    hasFrame: false,
    image: null,
    captureFailed: false,
    label: initialLabel,
  };
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<WorkspaceMediaSnapshot>) => {
    const next = { ...snapshot, ...patch };
    if (
      next.status === snapshot.status &&
      next.hasFrame === snapshot.hasFrame &&
      next.image === snapshot.image &&
      next.captureFailed === snapshot.captureFailed &&
      next.label === snapshot.label
    )
      return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const stop = () => {
    sourceGeneration++;
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    refreshTimer = null;
    const release = stopSource;
    stopSource = null;
    release?.();
  };
  const capture = () => {
    if (!active || live || !snapshot.hasFrame || snapshot.image || capturing) return;
    capturing = true;
    const generation = ++captureGeneration;
    const capturedAt = new Date(lastFrameAt).toISOString();
    const finish = (blob: Blob | null) => {
      if (!active || live || generation !== captureGeneration) return;
      capturing = false;
      const image =
        blob && blob.size > 0 && blob.size <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
          ? Object.freeze({ blob, capturedAt })
          : null;
      publish({ image, captureFailed: image === null });
    };
    try {
      canvas.toBlob(finish, "image/png");
    } catch {
      // A cross-origin MJPEG frame may be viewable while its pixels cannot be attached.
      finish(null);
    }
  };
  const pause = () => {
    if (!active) return;
    live = false;
    stop();
    publish({ status: "paused" });
    capture();
  };
  const start = (following: boolean, sourceKey: string) => {
    if (active && live === following && currentSourceKey === sourceKey) return;
    if (!live && following) accessRefusals = 0;
    currentSourceKey = sourceKey;
    active = true;
    live = following;
    if (!live && snapshot.hasFrame) {
      pause();
      return;
    }
    captureGeneration++;
    capturing = false;
    publish({ image: null, captureFailed: false, status: "connecting" });
    stop();
    const generation = ++sourceGeneration;
    const current = () => active && generation === sourceGeneration;
    const release = source(canvas, {
      onFrame: () => {
        if (!current()) return;
        accessRefusals = 0;
        lastFrameAt = Date.now();
        publish({ hasFrame: true, status: "live", label: readLabel() });
        if (!live) pause();
      },
      onStatus: (status) => {
        if (current()) publish({ status });
      },
      onUnauthorized: (refreshAccess) => {
        if (!current()) return;
        accessRefusals++;
        if (accessRefusals >= 3) {
          stop();
          publish({ status: "unavailable" });
          return;
        }
        refreshTimer = setTimeout(
          () => {
            refreshTimer = null;
            if (current()) refreshAccess();
          },
          accessRefusals === 1 ? 0 : 2_000,
        );
      },
    });
    if (current()) stopSource = release;
    else release();
  };
  return {
    canvas,
    start,
    pause,
    getSnapshot: () => snapshot,
    isCurrentImage: (image: WorkspaceImageCapture) => active && !live && snapshot.image === image,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    suspend() {
      active = false;
      stop();
      captureGeneration++;
      capturing = false;
      publish({ image: null });
    },
  };
}
