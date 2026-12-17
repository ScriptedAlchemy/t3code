import type { DeviceFrameSink } from "@t3tools/client-runtime/device/frame";
import {
  createPreviewFramePainter,
  createPreviewStreamClient,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import {
  createDeviceStreamClient,
  type DeviceScreenSize,
  type DeviceStreamClient,
  type DeviceStreamTarget,
  type DeviceStreamEvents,
} from "@t3tools/client-runtime/device/stream";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { DevicePlatform } from "@t3tools/contracts";

import { deviceScreenRotation } from "../device/deviceFrameLayout";
import type { WorkspaceMediaSource } from "./workspaceMediaSession";

const MAX_FRAME_EDGE = 1280;
const MJPEG_FRAME_INTERVAL_MS = 250;

export function browserWorkspaceMediaSource(
  input: {
    readonly access: DeviceHubAccess;
    readonly threadId: string;
    readonly tabId: string;
    readonly onUnauthorized: () => void;
  },
  connect: (...args: Parameters<typeof createPreviewStreamClient>) => {
    stop: () => void;
  } = createPreviewStreamClient,
  createPainter = createPreviewFramePainter,
): WorkspaceMediaSource {
  return (canvas, events) => {
    const painter = createPainter(canvas, events.onFrame);
    const client = connect(
      {
        access: input.access,
        threadId: input.threadId,
        tabId: input.tabId,
        maxWidth: MAX_FRAME_EDGE,
        maxHeight: MAX_FRAME_EDGE,
        interactive: false,
      },
      {
        onFrame: painter.paint,
        onViewport: () => undefined,
        onConnectedChange: (connected) =>
          events.onStatus(connected ? "connecting" : "disconnected"),
        onUnauthorized: () => events.onUnauthorized(input.onUnauthorized),
        onGone: () => events.onStatus("unavailable"),
        onHostSetup: () => events.onStatus("unavailable"),
      },
    );
    return () => {
      painter.stop();
      client.stop();
    };
  };
}

export function deviceWorkspaceMediaSource(
  input: {
    readonly access: DeviceHubAccess;
    readonly platform: DevicePlatform;
    readonly deviceId: string;
    readonly serveSimOnly: boolean;
    readonly onUnauthorized: () => void;
    readonly resolve?: Parameters<typeof createDeviceStreamClient>[3];
  },
  connect: (
    target: DeviceStreamTarget,
    sink: DeviceFrameSink,
    events: DeviceStreamEvents,
    resolve?: Parameters<typeof createDeviceStreamClient>[3],
  ) => Pick<DeviceStreamClient, "start" | "stop" | "setMjpegImage"> = createDeviceStreamClient,
): WorkspaceMediaSource {
  return (canvas, events) => {
    const context = canvas.getContext("2d");
    let stopped = false;
    let screen: DeviceScreenSize | null = null;
    let mjpeg: HTMLImageElement | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const present = (source: CanvasImageSource, width: number, height: number) => {
      if (stopped || !context || width <= 0 || height <= 0) return false;
      const rotation = deviceScreenRotation(input.platform, screen);
      const scale = Math.min(1, MAX_FRAME_EDGE / width, MAX_FRAME_EDGE / height);
      const scaledWidth = Math.max(1, Math.round(width * scale));
      const scaledHeight = Math.max(1, Math.round(height * scale));
      const sideways = rotation === 90 || rotation === -90;
      const outputWidth = sideways ? scaledHeight : scaledWidth;
      const outputHeight = sideways ? scaledWidth : scaledHeight;
      if (canvas.width !== outputWidth || canvas.height !== outputHeight) {
        canvas.width = outputWidth;
        canvas.height = outputHeight;
      }
      context.save();
      context.translate(outputWidth / 2, outputHeight / 2);
      context.rotate((rotation * Math.PI) / 180);
      context.drawImage(source, -scaledWidth / 2, -scaledHeight / 2, scaledWidth, scaledHeight);
      context.restore();
      events.onFrame();
      return true;
    };
    const sampleMjpeg = () => {
      timer = null;
      if (stopped || !mjpeg) return;
      if (mjpeg.naturalWidth > 0 && mjpeg.naturalHeight > 0)
        present(mjpeg, mjpeg.naturalWidth, mjpeg.naturalHeight);
      if (!stopped && mjpeg) timer = setTimeout(sampleMjpeg, MJPEG_FRAME_INTERVAL_MS);
    };
    const client = connect(
      {
        access: input.access,
        platform: input.platform,
        deviceId: input.deviceId,
        serveSimOnly: input.serveSimOnly,
        videoOnly: true,
      },
      { present },
      {
        onScreen: (next) => {
          screen = next;
        },
        onStatus: (status) =>
          events.onStatus(
            status === "streaming" ? "live" : status === "error" ? "unavailable" : "connecting",
          ),
        onUnauthorized: () => events.onUnauthorized(input.onUnauthorized),
        onMjpegFallback: () => {
          if (stopped) return;
          mjpeg = new Image();
          mjpeg.crossOrigin = input.access.credentials ? "use-credentials" : "anonymous";
          const image = mjpeg;
          let opaqueRetry = false;
          image.addEventListener("error", (event) => {
            if (stopped || image !== mjpeg || opaqueRetry) return;
            // Some native routes can display an opaque image but cannot authorize pixel reads.
            opaqueRetry = true;
            event.stopImmediatePropagation();
            client.setMjpegImage(null);
            image.removeAttribute("crossorigin");
            client.setMjpegImage(image);
          });
          client.setMjpegImage(mjpeg);
          if (timer !== null) clearTimeout(timer);
          sampleMjpeg();
        },
        onCanvasVideo: () => {
          mjpeg = null;
          if (timer !== null) clearTimeout(timer);
          timer = null;
        },
        onInputConnected: () => undefined,
      },
      input.resolve,
    );
    client.start();
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      mjpeg = null;
      client.stop();
    };
  };
}
