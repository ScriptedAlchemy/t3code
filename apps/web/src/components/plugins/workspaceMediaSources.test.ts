import type { DeviceFrameSink } from "@t3tools/client-runtime/device/frame";
import type { DeviceStreamEvents, DeviceStreamTarget } from "@t3tools/client-runtime/device/stream";
import type {
  PreviewStreamEvents,
  PreviewStreamTarget,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { describe, expect, it, vi } from "vite-plus/test";

import { browserWorkspaceMediaSource, deviceWorkspaceMediaSource } from "./workspaceMediaSources";
import { createWorkspaceMediaSession, type WorkspaceMediaEvents } from "./workspaceMediaSession";

const mocks = vi.hoisted(() => ({
  browser: vi.fn(),
  painter: vi.fn(),
  device: vi.fn(),
}));

vi.mock("@t3tools/client-runtime/preview/server-browser-stream", () => ({
  createPreviewStreamClient: mocks.browser,
  createPreviewFramePainter: mocks.painter,
}));
vi.mock("@t3tools/client-runtime/device/stream", () => ({
  createDeviceStreamClient: mocks.device,
}));

function setup() {
  mocks.browser.mockReset();
  mocks.painter.mockReset();
  mocks.device.mockReset();
  return {
    access: {
      httpBase: "https://example.test/media",
      wsBase: "wss://example.test/media",
      query: {},
      credentials: false,
    },
    events: {
      onFrame: vi.fn(),
      onStatus: vi.fn(),
      onUnauthorized: (refreshAccess: () => void) => refreshAccess(),
    },
    onUnauthorized: vi.fn(),
  };
}

describe("workspace media sources", () => {
  it("bounds access recovery and cancels a pending credential refresh when the user pauses", () => {
    setup();
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { createElement: () => ({ className: "" }) },
    });
    vi.useFakeTimers();
    try {
      let events: WorkspaceMediaEvents | undefined;
      const refresh = vi.fn();
      const session = createWorkspaceMediaSession(
        (_canvas, next) => {
          events = next;
          return () => undefined;
        },
        "Screen",
        () => "Screen",
      );
      session.start(true, "one");
      events!.onUnauthorized(refresh);
      session.pause();
      vi.runOnlyPendingTimers();
      expect(refresh).not.toHaveBeenCalled();

      session.start(true, "two");
      events!.onUnauthorized(refresh);
      vi.runOnlyPendingTimers();
      session.start(true, "three");
      events!.onUnauthorized(refresh);
      vi.runOnlyPendingTimers();
      session.start(true, "four");
      events!.onUnauthorized(refresh);
      expect(session.getSnapshot().status).toBe("unavailable");
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      events!.onUnauthorized(refresh);
      expect(vi.getTimerCount()).toBe(0);
      session.suspend();
    } finally {
      vi.useRealTimers();
      if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
      else Reflect.deleteProperty(globalThis, "document");
    }
  });

  it("observes an existing browser tab without acquiring control and releases its decoder before its client", () => {
    const { access, events, onUnauthorized } = setup();
    const painter = { paint: vi.fn(), stop: vi.fn() };
    const client = { stop: vi.fn(), send: vi.fn() };
    let remote: PreviewStreamEvents | undefined;
    mocks.painter.mockReturnValue(painter);
    mocks.browser.mockImplementation(
      (_target: PreviewStreamTarget, callbacks: PreviewStreamEvents) => {
        remote = callbacks;
        return client;
      },
    );
    const canvas = {} as HTMLCanvasElement;
    const stop = browserWorkspaceMediaSource({
      access,
      threadId: "source-thread",
      tabId: "tab-a",
      onUnauthorized,
    })(canvas, events);
    expect(mocks.browser.mock.calls[0]![0]).toMatchObject({
      threadId: "source-thread",
      tabId: "tab-a",
      interactive: false,
    });
    remote!.onFrame(new ArrayBuffer(2));
    remote!.onConnectedChange(true);
    remote!.onUnauthorized();
    expect(painter.paint).toHaveBeenCalledOnce();
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(client.send).not.toHaveBeenCalled();
    stop();
    expect(painter.stop).toHaveBeenCalledOnce();
    expect(client.stop).toHaveBeenCalledOnce();
    expect(painter.stop.mock.invocationCallOrder[0]).toBeLessThan(
      client.stop.mock.invocationCallOrder[0]!,
    );
  });

  it("receives bounded rotated device frames without input, then stops its MJPEG sampling on pause", () => {
    const { access, events, onUnauthorized } = setup();
    const context = {
      save: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      drawImage: vi.fn(),
      restore: vi.fn(),
    };
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => context,
    } as unknown as HTMLCanvasElement;
    const client = {
      start: vi.fn(),
      stop: vi.fn(),
      setMjpegImage: vi.fn(),
      sendTouch: vi.fn(),
      sendText: vi.fn(),
      sendKey: vi.fn(),
      pressButton: vi.fn(),
      rotate: vi.fn(),
    };
    let sink: DeviceFrameSink | undefined;
    let remote: DeviceStreamEvents | undefined;
    mocks.device.mockImplementation(
      (_target: DeviceStreamTarget, output: DeviceFrameSink, callbacks: DeviceStreamEvents) => {
        sink = output;
        remote = callbacks;
        return client;
      },
    );
    const previousImage = Object.getOwnPropertyDescriptor(globalThis, "Image");
    Object.defineProperty(globalThis, "Image", {
      configurable: true,
      value: class {
        naturalWidth = 1600;
        naturalHeight = 800;
        crossOrigin = "";
        addEventListener = vi.fn();
        removeAttribute = vi.fn();
      },
    });
    vi.useFakeTimers();
    try {
      const stop = deviceWorkspaceMediaSource({
        access,
        platform: "ios",
        deviceId: "device-a",
        serveSimOnly: false,
        onUnauthorized,
      })(canvas, events);
      expect(mocks.device.mock.calls[0]![0]).toMatchObject({
        deviceId: "device-a",
        videoOnly: true,
      });
      remote!.onScreen({ width: 2, height: 4, orientation: "landscape_left" });
      expect(sink!.present({} as CanvasImageSource, 2, 4)).toBe(true);
      expect([canvas.width, canvas.height]).toEqual([4, 2]);
      expect(context.rotate).toHaveBeenLastCalledWith(Math.PI / 2);

      remote!.onScreen({ width: 1600, height: 800, orientation: "landscape_left" });
      remote!.onMjpegFallback("https://example.test/stream.mjpeg");
      expect(client.setMjpegImage).toHaveBeenCalledOnce();
      expect([canvas.width, canvas.height]).toEqual([1280, 640]);
      expect(vi.getTimerCount()).toBe(1);
      const frames = events.onFrame.mock.calls.length;
      stop();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(1000);
      expect(events.onFrame).toHaveBeenCalledTimes(frames);
      expect(sink!.present({} as CanvasImageSource, 2, 4)).toBe(false);
      expect(client.stop).toHaveBeenCalledOnce();
      for (const input of [
        client.sendTouch,
        client.sendText,
        client.sendKey,
        client.pressButton,
        client.rotate,
      ])
        expect(input).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      if (previousImage) Object.defineProperty(globalThis, "Image", previousImage);
      else Reflect.deleteProperty(globalThis, "Image");
    }
  });
});
