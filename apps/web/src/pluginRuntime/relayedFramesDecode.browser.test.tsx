import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import { pluginRuntimeDelivery } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  workspacePanelHandlers,
  workspacePanelMount,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import { createWorkspaceFramesBinding } from "@t3tools/client-runtime/pluginRuntime/workspacePanelFrames";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { ActivitySnapshot } from "@t3tools/plugin-api/ui";
import { describe, expect, it } from "@rstest/core";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { relayedFrameSource } from "./relayedFrames";

const WIDTH = 64;
const HEIGHT = 48;
const scope = { environmentId: "env", projectId: "p", threadId: "t" };
const android = {
  kind: "device",
  environmentId: "env",
  threadId: "t",
  hostId: "host",
  deviceId: "emu",
  platform: "android",
  name: "Pixel",
} as const;
const activity: ActivitySnapshot = {
  scope,
  status: "live",
  sequence: 1,
  actors: [{ id: "a:t", label: "Thread", environmentId: "env", sourceThreadId: "t" }],
  entries: [],
  truncated: false,
};

/** A test pattern, red on the left and blue on the right, encoded by this browser as one H.264 IDR. */
async function encodedPattern(): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("2d")!;
  context.fillStyle = "rgb(255, 0, 0)";
  context.fillRect(0, 0, WIDTH / 2, HEIGHT);
  context.fillStyle = "rgb(0, 0, 255)";
  context.fillRect(WIDTH / 2, 0, WIDTH / 2, HEIGHT);
  const chunks: Uint8Array[] = [];
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      chunks.push(bytes);
    },
    error: (cause) => {
      throw cause;
    },
  });
  // Baseline profile in Annex B, the form an Android emulator's encoder sends.
  encoder.configure({
    codec: "avc1.42001f",
    width: WIDTH,
    height: HEIGHT,
    bitrate: 1_000_000,
    framerate: 30,
    avc: { format: "annexb" },
  });
  const frame = new VideoFrame(canvas, { timestamp: 0 });
  encoder.encode(frame, { keyFrame: true });
  frame.close();
  await encoder.flush();
  encoder.close();
  expect(chunks).toHaveLength(1);
  return chunks[0]!;
}

/** The host's socket, which the test feeds as an Android emulator would. */
class ControlledSocket {
  static opened: ControlledSocket[] = [];
  binaryType = "blob";
  readyState = 0;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    ControlledSocket.opened.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
}

describe("relayed Android frames, decoded by WebCodecs", () => {
  it("draws the pattern a real H.264 keyframe carries, from the host's socket to the page's canvas", async () => {
    const support = await VideoDecoder.isConfigSupported({ codec: "avc1.42001f" });
    // The test browser must decode H.264; a browser that cannot would make this check meaningless.
    expect(support.supported).toBe(true);
    const idr = await encodedPattern();

    const registry = AtomRegistry.make();
    const access = {
      httpBase: "https://env.example/hub",
      wsBase: "wss://env.example/hub",
      query: { wsTicket: "secret" },
      credentials: false,
    };
    const frames = createWorkspaceFramesBinding({
      registry,
      previewAccess: () => Atom.make(AsyncResult.success(access)),
      deviceAccess: () => Atom.make(AsyncResult.success(access)),
      fetch: (async () => ({ status: 404, body: null })) as never,
      WebSocket: ControlledSocket as never,
      session: () =>
        Atom.make(
          AsyncResult.success({ authenticated: true, scopes: ["orchestration:read"] } as never),
        ),
      config: () =>
        Atom.make({
          environment: { environmentId: "env" },
          featurePlugins: [
            {
              pluginId: "t3/follow",
              releaseId: "1",
              hostApiVersion: featureHostCompatibility.hostApiVersion,
              available: true,
              generation: "g1",
              operations: [],
            },
          ],
        }) as never,
      previewTabs: () => Atom.make({ tabs: [] }),
      deviceState: () => Atom.make(AsyncResult.success({ sessions: [android] })),
    })("env", { pluginId: "t3/follow", releaseId: "1" });
    const mount = workspacePanelMount({
      contributionId: "t3/follow/pane",
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity,
      canReadFiles: false,
      attach: null,
      screens: true,
    })!;
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () =>
        workspacePanelHandlers({
          mount,
          access: () => ({ sourceThreadIds: ["t"], canReadFiles: false, attach: null }),
          open: () => false,
          readFile: async () => null,
          frames,
        }),
      send: (message) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
    });
    client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    client.post({ _tag: "ready" });

    const canvas = document.createElement("canvas");
    const painted: Array<string | undefined> = [];
    const statuses: string[] = [];
    const stop = relayedFrameSource(client, android)(canvas, {
      onFrame: (frameRef) => void painted.push(frameRef),
      onStatus: (status) => void statuses.push(status),
      onUnauthorized: () => {},
    });
    await expect.poll(() => ControlledSocket.opened.length).toBe(1);
    const socket = ControlledSocket.opened[0]!;
    socket.readyState = 1;
    socket.onopen!();
    socket.onmessage!({ data: idr.slice().buffer });

    await expect.poll(() => painted.length, { timeout: 10_000 }).toBe(1);
    expect(statuses).not.toContain("unavailable");
    // Video carries no host-held image, so a capture of it falls back to sending its pixels.
    expect(painted).toEqual([undefined]);
    expect([canvas.width, canvas.height]).toEqual([WIDTH, HEIGHT]);
    const pixel = (x: number, y: number) => [
      ...canvas.getContext("2d")!.getImageData(x, y, 1, 1).data,
    ];
    const [lr, lg, lb] = pixel(WIDTH / 4, HEIGHT / 2);
    const [rr, rg, rb] = pixel((3 * WIDTH) / 4, HEIGHT / 2);
    // Lossy coding moves colours a little, never across the halves.
    expect(lr).toBeGreaterThan(200);
    expect(lg).toBeLessThan(60);
    expect(lb).toBeLessThan(60);
    expect(rb).toBeGreaterThan(200);
    expect(rr).toBeLessThan(60);
    expect(rg).toBeLessThan(60);
    stop();
  });
});
