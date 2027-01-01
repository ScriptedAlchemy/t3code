import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import {
  WORKSPACE_FRAME_MAX_EDGE,
  WorkspaceFrameUpdate,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanelFrames";
import type { WorkspaceResource } from "@t3tools/plugin-api/ui";
import * as Schema from "effect/Schema";

import type { WorkspaceFrameSource } from "../components/plugins/WorkspaceResourceView";

export type FrameResource = Extract<WorkspaceResource, { kind: "preview" | "device" }>;

const decodeFrame = Schema.decodeUnknownOption(WorkspaceFrameUpdate);

/** Encoded frames a decoder may hold before the page stops taking more from the host. */
const DECODE_QUEUE_LIMIT = 2;
/** Decoder failures in a row, with no frame drawn between, before the screen is given up. */
const MAX_DECODER_RESTARTS = 3;

/** The decoder the page uses; WebCodecs in a browser, or a test's controlled stand-in. */
export interface RelayedVideoDecoder {
  readonly state: string;
  readonly decodeQueueSize: number;
  configure(config: { readonly codec: string; readonly optimizeForLatency: boolean }): void;
  decode(chunk: {
    readonly type: "key" | "delta";
    readonly timestamp: number;
    readonly data: Uint8Array;
  }): void;
  close(): void;
  addEventListener(type: "dequeue", listener: () => void, options: { once: true }): void;
}

export type RelayedDecoderFactory = (init: {
  readonly output: (frame: {
    readonly displayWidth: number;
    readonly displayHeight: number;
    readonly source: CanvasImageSource;
    readonly close: () => void;
  }) => void;
  readonly error: () => void;
}) => RelayedVideoDecoder | null;

/** WebCodecs, configured as web's own Android viewer configures it: Annex B, low latency. */
const webCodecsDecoder: RelayedDecoderFactory = ({ output, error }) => {
  if (!("VideoDecoder" in globalThis) || !("EncodedVideoChunk" in globalThis)) return null;
  const decoder = new VideoDecoder({
    output: (frame) =>
      output({
        displayWidth: frame.displayWidth,
        displayHeight: frame.displayHeight,
        source: frame,
        close: () => frame.close(),
      }),
    error,
  });
  return {
    get state() {
      return decoder.state;
    },
    get decodeQueueSize() {
      return decoder.decodeQueueSize;
    },
    configure: (config) => decoder.configure(config),
    decode: (chunk) => decoder.decode(new EncodedVideoChunk(chunk)),
    close: () => decoder.close(),
    addEventListener: (type, listener, options) =>
      decoder.addEventListener(type, listener, options),
  };
};

/** Decodes standard base64 into bytes. */
function frameBytes(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function draw(
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
) {
  const scale = Math.min(
    1,
    WORKSPACE_FRAME_MAX_EDGE / sourceWidth,
    WORKSPACE_FRAME_MAX_EDGE / sourceHeight,
  );
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  context.drawImage(source, 0, 0, width, height);
}

/**
 * Paints the frames the native client relays for one resource: images directly, and an Android
 * screen's H.264 through the page's decoder. Each frame is taken only once the previous one is
 * drawn or queued for decoding, so the host holds back the rest. A decoder failure starts a new
 * watch, which makes the host ask the device for a fresh keyframe; stopping ends the watch.
 */
export function relayedFrameSource(
  bridge: Pick<PluginRuntimeClient, "request">,
  resource: FrameResource,
  createDecoder: RelayedDecoderFactory = webCodecsDecoder,
): WorkspaceFrameSource {
  return (canvas, events) => {
    const context = canvas.getContext("2d");
    let stopped = false;
    let watch: AbortController | null = null;
    let decoder: RelayedVideoDecoder | null = null;
    let codec: string | null = null;
    let awaitingKey = true;
    let restarts = 0;
    let timestamp = 0;
    const closeDecoder = () => {
      try {
        decoder?.close();
      } catch {}
      decoder = null;
      codec = null;
      awaitingKey = true;
    };
    /** `frameRef` names the host's held bytes of exactly what was painted, for a capture. */
    const drawn = (frameRef?: string) => {
      restarts = 0;
      events.onFrame(frameRef);
    };
    const restart = () => {
      closeDecoder();
      watch?.abort();
      if (stopped) return;
      if (++restarts > MAX_DECODER_RESTARTS) return events.onStatus("unavailable");
      events.onStatus("connecting");
      start();
    };
    const video = async (frame: Extract<WorkspaceFrameUpdate, { codec: string }>) => {
      if (frame.key && (decoder === null || decoder.state === "closed" || codec !== frame.codec)) {
        closeDecoder();
        // A replaced decoder can still report; only the current one may paint or restart.
        let created: RelayedVideoDecoder | null = null;
        const current = () => !stopped && created !== null && decoder === created;
        created = createDecoder({
          output: (decoded) => {
            const paint = current();
            try {
              if (paint && context)
                draw(canvas, context, decoded.source, decoded.displayWidth, decoded.displayHeight);
            } finally {
              decoded.close();
            }
            if (paint) drawn();
          },
          error: () => {
            if (current()) restart();
          },
        });
        decoder = created;
        if (decoder === null) throw new Error("this page cannot decode video");
        decoder.configure({ codec: frame.codec, optimizeForLatency: true });
        codec = frame.codec;
      }
      // A delta frame cannot decode without its keyframe; the host sends nothing else first.
      if (decoder === null || (awaitingKey && !frame.key)) return;
      awaitingKey = false;
      decoder.decode({
        type: frame.key ? "key" : "delta",
        timestamp: frame.timestamp ?? (timestamp += 16_667),
        data: frameBytes(frame.data),
      });
      while (!stopped && decoder !== null && decoder.decodeQueueSize > DECODE_QUEUE_LIMIT) {
        const waiting = decoder;
        await new Promise<void>((resolve) =>
          waiting.addEventListener("dequeue", resolve, { once: true }),
        );
      }
    };
    const image = async (frame: Extract<WorkspaceFrameUpdate, { mime: string }>) => {
      if (!context) throw new Error("no canvas");
      const watching = watch;
      const bitmap = await createImageBitmap(
        new Blob([frameBytes(frame.data)], { type: frame.mime }),
      );
      try {
        // A frame decoded after a restart or stop belongs to a watch that is gone.
        if (stopped || watch !== watching) return;
        draw(canvas, context, bitmap, bitmap.width, bitmap.height);
        // A capture of these pixels attaches the host's original bytes by this reference.
        drawn(frame.frameId);
      } finally {
        bitmap.close();
      }
    };
    const start = () => {
      const current = new AbortController();
      watch = current;
      void bridge
        .request("workspace.watchFrames", { resource }, current.signal, async (update) => {
          // A replaced watch's late frame must not reach the current decoder or canvas.
          if (stopped || watch !== current) return;
          const frame = decodeFrame(update);
          if (frame._tag === "None") throw new Error("unreadable frame");
          if ("codec" in frame.value) await video(frame.value);
          else await image(frame.value);
        })
        .then(() => {
          // The host ended the stream: the resource closed, or the panel may no longer show it.
          if (!stopped && watch === current) {
            closeDecoder();
            events.onStatus("unavailable");
          }
        });
    };
    events.onStatus("connecting");
    start();
    return () => {
      stopped = true;
      watch?.abort();
      closeDecoder();
    };
  };
}
