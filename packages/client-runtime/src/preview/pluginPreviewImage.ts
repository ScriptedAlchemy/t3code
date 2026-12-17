// oxlint-disable effecttsgo/global-timers, effecttsgo/global-fetch -- This browser transport runs without an Effect runtime.
import {
  PLUGIN_PREVIEW_MAX_FRAME_BYTES,
  PLUGIN_PREVIEW_OBSERVATION_HEADER,
  PluginPreviewObservation,
  type PluginPreviewSessionInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { withDeviceHubQuery, type DeviceHubAccess } from "../device/hubAccess.ts";

export type PluginPreviewImageStatus =
  | "connecting"
  | "live"
  | "disconnected"
  | "capture-failed"
  | "forbidden"
  | "ended";
export interface PluginPreviewImageFrame {
  readonly blob: Blob;
  readonly observation: PluginPreviewObservation;
}

const decodeObservation = Schema.decodeUnknownSync(PluginPreviewObservation);

async function readFrame(response: Response): Promise<PluginPreviewImageFrame> {
  const contentType = response.headers.get("content-type")?.split(";")[0];
  const header = response.headers.get(PLUGIN_PREVIEW_OBSERVATION_HEADER);
  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (
    (contentType !== "image/png" && contentType !== "image/jpeg") ||
    header === null ||
    header.length > 8192 ||
    declaredLength > PLUGIN_PREVIEW_MAX_FRAME_BYTES ||
    response.body === null
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Invalid preview frame.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let length = 0;
  try {
    const observation = decodeObservation(JSON.parse(decodeURIComponent(header)));
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > PLUGIN_PREVIEW_MAX_FRAME_BYTES)
        throw new Error("Preview frame exceeds the size limit.");
      chunks.push(new Uint8Array(chunk.value));
    }
    if (length === 0) throw new Error("Empty preview frame.");
    return { blob: new Blob(chunks, { type: contentType }), observation };
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createPluginPreviewImageClient(options: {
  readonly access: DeviceHubAccess;
  readonly input: PluginPreviewSessionInput;
  readonly onFrame: (frame: PluginPreviewImageFrame) => void;
  readonly onStatus: (status: PluginPreviewImageStatus) => void;
  readonly onUnauthorized: () => void;
}) {
  let stopped = false;
  let generation = 0;
  let pending: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const visibility = typeof document === "undefined" ? undefined : document;
  const visible = () => visibility?.visibilityState !== "hidden";
  const query = new URLSearchParams(options.input);
  const url = withDeviceHubQuery(
    options.access.httpBase + "/frame?" + query.toString(),
    options.access,
  );
  const cancel = () => {
    generation++;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending?.abort();
    pending = undefined;
  };
  const next = () => {
    if (stopped || !visible() || pending !== undefined) return;
    const controller = new AbortController();
    pending = controller;
    const epoch = generation;
    let retry = true;
    const current = () => !stopped && generation === epoch && !controller.signal.aborted;
    void (async () => {
      try {
        const response = await fetch(url, {
          signal: controller.signal,
          credentials: options.access.credentials ? "include" : "omit",
          cache: "no-store",
        });
        if (!current()) return;
        if (response.status === 401) {
          retry = false;
          options.onStatus("forbidden");
          options.onUnauthorized();
          return;
        }
        if (response.status === 403 || response.status === 404 || response.status === 410) {
          retry = false;
          options.onStatus(response.status === 403 ? "forbidden" : "ended");
          return;
        }
        if (!response.ok) {
          options.onStatus("capture-failed");
          return;
        }
        let frame: PluginPreviewImageFrame;
        try {
          frame = await readFrame(response);
        } catch {
          if (current()) options.onStatus("capture-failed");
          return;
        }
        if (!current()) return;
        options.onFrame(frame);
        options.onStatus("live");
      } catch {
        if (current()) options.onStatus("disconnected");
      } finally {
        if (pending === controller) pending = undefined;
        if (current() && retry && visible()) timer = setTimeout(next, 1000);
      }
    })();
  };
  const onVisibility = () => {
    cancel();
    if (visible()) {
      options.onStatus("connecting");
      next();
    }
  };
  visibility?.addEventListener("visibilitychange", onVisibility);
  options.onStatus("connecting");
  next();
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      cancel();
      visibility?.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
