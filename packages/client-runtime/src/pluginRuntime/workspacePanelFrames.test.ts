import type { ActivitySnapshot } from "@t3tools/plugin-api/activity";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { describe, expect, it } from "@rstest/core";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { createPluginRuntimeClient } from "./client.ts";
import { createPluginRuntimeHost } from "./host.ts";
import { pluginRuntimeDelivery } from "./protocol.ts";
import {
  WORKSPACE_FRAME_MAX_WATCHES,
  workspacePanelHandlers,
  workspacePanelMount,
} from "./workspacePanel.ts";
import {
  createMjpegFrameParser,
  createWorkspaceFramesBinding,
  WORKSPACE_FRAME_MAX_BYTES,
  workspaceFrameBase64,
  workspaceFrameMime,
  WORKSPACE_FRAME_MAX_REOPENS,
  type WorkspaceFrameOpen,
  type WorkspaceFramePermission,
  type WorkspaceFrameSink,
  type WorkspaceFrameUpdate,
} from "./workspacePanelFrames.ts";

const scope = { environmentId: "env", projectId: "p", threadId: "t" };
const activity: ActivitySnapshot = {
  scope,
  status: "live",
  sequence: 1,
  actors: [{ id: "a:t", label: "Thread", environmentId: "env", sourceThreadId: "t" }],
  entries: [],
  truncated: false,
};
const preview = { kind: "preview", environmentId: "env", threadId: "t", tabId: "tab" } as const;
const device = {
  kind: "device",
  environmentId: "env",
  threadId: "t",
  hostId: "host",
  deviceId: "sim",
  platform: "ios",
  name: "iPhone",
} as const;
const jpeg = (tag: number, size = 8) =>
  Uint8Array.from({ length: size }, (_, index) => [0xff, 0xd8, 0xff][index] ?? tag);

/** A controlled stream: the test pushes frames and sees when the relay stopped it. */
function controlledSource() {
  const opened: Array<{ sink: WorkspaceFrameSink; signal: AbortSignal; resource: unknown }> = [];
  let keyframes = 0;
  const open: WorkspaceFrameOpen = (resource, sink, signal, control) => {
    control({ requestKeyframe: () => void keyframes++ });
    opened.push({ resource, sink, signal });
  };
  return { open, opened, latest: () => opened.at(-1)!, keyframes: () => keyframes };
}

/** An H.264 access unit in Annex B form: sequence parameters and an IDR slice, or a delta slice. */
const unit = (key: boolean, tag = 0) => ({
  key,
  codec: "avc1.42e01f",
  timestamp: tag,
  data: Uint8Array.from(
    key ? [0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x65, tag] : [0, 0, 0, 1, 0x41, tag],
  ),
});

/** The production host and page client, joined through the script the native view injects. */
function connect(input: {
  readonly open: WorkspaceFrameOpen;
  readonly permitted?: () => WorkspaceFramePermission;
  readonly watch?: (resource: unknown, recheck: () => void) => () => void;
  readonly frames?: false;
}) {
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
        ...(input.frames === false
          ? {}
          : {
              frames: {
                open: input.open,
                permitted: input.permitted ?? (() => true),
                ...(input.watch ? { watch: input.watch } : {}),
              },
            }),
      } as never),
    send: (message) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.post({ _tag: "ready" });
  return { host, client };
}

/** A page that holds each frame until the test lets it finish painting. */
function watch(client: ReturnType<typeof createPluginRuntimeClient>, resource: unknown) {
  const frames: WorkspaceFrameUpdate[] = [];
  const painting: Array<() => void> = [];
  const controller = new AbortController();
  const answer = client.request(
    "workspace.watchFrames",
    { resource } as never,
    controller.signal,
    (update) =>
      new Promise<void>((resolve) => {
        frames.push(update as WorkspaceFrameUpdate);
        painting.push(resolve);
      }),
  );
  const paint = async () => {
    painting.shift()?.();
    await settle();
  };
  return { frames, answer, paint, controller };
}

/** Lets the bridge's promise chains run; every hop between page and host is a microtask. */
const settle = async () => {
  for (let index = 0; index < 50; index++) await Promise.resolve();
};

/** A sink that resolves once its stream ends, with the frames it received. */
function endingSink() {
  const received: Uint8Array[] = [];
  let ended!: (reason: string) => void;
  const end = new Promise<string>((resolve) => (ended = resolve));
  return {
    received,
    end,
    sink: {
      frame: (bytes: Uint8Array) => void received.push(bytes),
      video: () => {},
      end: (reason: string) => ended(reason),
    },
  };
}

describe("workspace panel frames", () => {
  it("relays images one at a time, replacing a frame that waited with a newer one", async () => {
    const source = controlledSource();
    const { client } = connect({ open: source.open });
    const page = watch(client, preview);
    await settle();
    expect(source.opened.map(({ resource }) => resource)).toEqual([preview]);
    const { sink } = source.latest();
    sink.frame(jpeg(1));
    await settle();
    sink.frame(jpeg(2));
    sink.frame(jpeg(3));
    await settle();
    // The first frame is still painting, so nothing else is sent yet.
    expect(page.frames).toHaveLength(1);
    await page.paint();
    // Frame 2 never left the host: 3 replaced it while the page painted 1.
    expect(page.frames.map(({ data }) => data)).toEqual([
      workspaceFrameBase64(jpeg(1)),
      workspaceFrameBase64(jpeg(3)),
    ]);
    expect(page.frames[0]).toMatchObject({ mime: "image/jpeg" });
    await page.paint();
    sink.end("ended");
    expect(await page.answer).toEqual({ ok: true, ended: true });
  });

  it("drops oversized frames and bytes that are not an image", async () => {
    const source = controlledSource();
    const { client } = connect({ open: source.open });
    const page = watch(client, preview);
    await settle();
    const { sink } = source.latest();
    sink.frame(jpeg(1, WORKSPACE_FRAME_MAX_BYTES + 1));
    await settle();
    sink.frame(new TextEncoder().encode("<script>alert(1)</script>"));
    await settle();
    sink.frame(new Uint8Array(0));
    await settle();
    expect(page.frames).toEqual([]);
    sink.frame(jpeg(4));
    await settle();
    expect(page.frames).toHaveLength(1);
    page.controller.abort();
  });

  it("checks grants before every frame and stops the stream once they no longer hold", async () => {
    const source = controlledSource();
    let allowed = true;
    const { client } = connect({ open: source.open, permitted: () => allowed });
    const page = watch(client, preview);
    await settle();
    const { sink, signal } = source.latest();
    sink.frame(jpeg(1));
    await settle();
    await page.paint();
    allowed = false;
    sink.frame(jpeg(2));
    expect(await page.answer).toEqual({ ok: false, code: "forbidden" });
    expect(page.frames).toHaveLength(1);
    expect(signal.aborted).toBe(true);
  });

  it("ends an idle stream as soon as a grant, scope, release or liveness change revokes it", async () => {
    const source = controlledSource();
    let allowed = true;
    let recheck = () => {};
    let unsubscribed = 0;
    const { client } = connect({
      open: source.open,
      permitted: () => allowed,
      watch: (_resource, next) => {
        recheck = next;
        return () => void unsubscribed++;
      },
    });
    const page = watch(client, device);
    await settle();
    allowed = false;
    recheck();
    expect(await page.answer).toEqual({ ok: false, code: "forbidden" });
    expect(source.latest().signal.aborted).toBe(true);
    expect(unsubscribed).toBe(1);
  });

  it("pauses a stream lost while reconnecting and reopens it once the resource is permitted", async () => {
    const source = controlledSource();
    let permission: WorkspaceFramePermission = true;
    let recheck = () => {};
    const { client } = connect({
      open: source.open,
      permitted: () => permission,
      watch: (_resource, next) => {
        recheck = next;
        return () => {};
      },
    });
    const page = watch(client, device);
    await settle();
    const first = source.latest();
    first.sink.frame(jpeg(1));
    await settle();
    await page.paint();

    // The client lost its session: the source stops, but the page's watch stays open.
    permission = "waiting";
    recheck();
    expect(first.signal.aborted).toBe(true);
    first.sink.frame(jpeg(2));
    await settle();
    expect(page.frames).toHaveLength(1);
    recheck();
    expect(source.opened).toHaveLength(1);

    permission = true;
    recheck();
    expect(source.opened).toHaveLength(2);
    const second = source.latest();
    second.sink.frame(jpeg(3));
    await settle();
    expect(page.frames).toHaveLength(2);
    await page.paint();

    // The stream dropped before the client noticed: the next notice opens it again, and the
    // closed source's late frames are ignored.
    second.sink.end("unavailable");
    expect(second.signal.aborted).toBe(true);
    second.sink.frame(jpeg(4));
    await settle();
    expect(page.frames).toHaveLength(2);
    recheck();
    expect(source.opened).toHaveLength(3);

    // A source that keeps ending with nothing sent gives up, rather than reopening without end.
    for (let attempt = 1; attempt < WORKSPACE_FRAME_MAX_REOPENS; attempt++) {
      source.latest().sink.end("unavailable");
      recheck();
    }
    expect(source.opened).toHaveLength(2 + WORKSPACE_FRAME_MAX_REOPENS);
    source.latest().sink.end("unavailable");
    expect(await page.answer).toEqual({ ok: false, code: "unavailable" });
  });

  it("stops the stream when the page switches away, reloads or the host is disposed", async () => {
    const source = controlledSource();
    const { client, host } = connect({ open: source.open });
    const switched = watch(client, preview);
    await settle();
    switched.controller.abort();
    await settle();
    expect(source.opened[0]!.signal.aborted).toBe(true);

    watch(client, preview);
    await settle();
    client.post({ _tag: "ready" });
    await settle();
    expect(source.opened[1]!.signal.aborted).toBe(true);

    watch(client, device);
    await settle();
    host.dispose();
    await settle();
    expect(source.opened[2]!.signal.aborted).toBe(true);
  });

  it("refuses resources outside the panel, other kinds, a host without a relay and too many watches", async () => {
    const source = controlledSource();
    const { client } = connect({ open: source.open });
    expect(await watch(client, { ...preview, threadId: "elsewhere" }).answer).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(await watch(client, { ...preview, environmentId: "other" }).answer).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(
      await watch(client, { kind: "command", environmentId: "env", threadId: "t", itemId: "x" })
        .answer,
    ).toEqual({ ok: false, code: "unavailable" });
    expect(source.opened).toEqual([]);

    const pages = Array.from({ length: WORKSPACE_FRAME_MAX_WATCHES }, () => watch(client, preview));
    await settle();
    expect(await watch(client, preview).answer).toEqual({ ok: false, code: "busy" });
    for (const page of pages) page.controller.abort();

    const without = connect({ open: source.open, frames: false });
    expect(await watch(without.client, preview).answer).toEqual({ ok: false, code: "unavailable" });
  });
  it("relays an Android stream from its keyframe on, and asks for a new one after any loss", async () => {
    const source = controlledSource();
    const { client } = connect({ open: source.open });
    const page = watch(client, { ...device, platform: "android" });
    await settle();
    const { sink } = source.latest();
    // Nothing before the first keyframe can decode, so nothing is sent and one keyframe is asked.
    sink.video(unit(false, 1));
    sink.video(unit(false, 2));
    await settle();
    expect(page.frames).toEqual([]);
    expect(source.keyframes()).toBe(1);

    sink.video(unit(true, 3));
    await settle();
    sink.video(unit(false, 4));
    await settle();
    // Frame 3 is still decoding and 4 waits; 5 cannot be skipped over, so the chain breaks there.
    sink.video(unit(false, 5));
    sink.video(unit(false, 6));
    await settle();
    expect(source.keyframes()).toBe(2);
    await page.paint();
    await page.paint();
    expect(
      page.frames.map((frame) => ("key" in frame ? [frame.key, frame.timestamp] : null)),
    ).toEqual([
      [true, 3],
      [false, 4],
    ]);
    expect(page.frames[0]).toMatchObject({
      codec: "avc1.42e01f",
      data: workspaceFrameBase64(unit(true, 3).data),
    });

    // The next keyframe restores the stream; a corrupt unit breaks it again.
    sink.video(unit(true, 7));
    await settle();
    await page.paint();
    sink.video({ ...unit(false, 8), codec: "vp8" });
    sink.video(unit(false, 9));
    await settle();
    expect(page.frames.map((frame) => ("key" in frame ? frame.timestamp : null))).toEqual([
      3, 4, 7,
    ]);
    expect(source.keyframes()).toBe(3);
    page.controller.abort();
  });

  it("names each relayed image by the host's held reference", async () => {
    const source = controlledSource();
    const held: unknown[] = [];
    const mount = workspacePanelMount({
      contributionId: "t3/follow/pane",
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity,
      canReadFiles: false,
      attach: null,
      screens: true,
    })!;
    const handlers = workspacePanelHandlers({
      mount,
      access: () => ({ sourceThreadIds: ["t"], canReadFiles: false, attach: null }),
      open: () => false,
      readFile: async () => null,
      media: {
        frames: {
          put: (frame: { resource: unknown; mimeType: string }) => (
            held.push([frame.resource, frame.mimeType]),
            `frame-${held.length}`
          ),
        },
      },
      frames: { open: source.open, permitted: () => true },
    } as never);
    const updates: unknown[] = [];
    const watching = handlers["workspace.watchFrames"]!(
      { resource: preview } as never,
      new AbortController().signal,
      async (update) => void updates.push(update),
    );
    await settle();
    source.latest().sink.frame(jpeg(1));
    await settle();
    expect(updates).toEqual([
      { mime: "image/jpeg", data: workspaceFrameBase64(jpeg(1)), frameId: "frame-1" },
    ]);
    expect(held).toEqual([[preview, "image/jpeg"]]);
    source.latest().sink.end("ended");
    expect(await watching).toEqual({ ok: true, ended: true });
  });
});

describe("workspace frame bytes", () => {
  it("names only real images and encodes base64 exactly", () => {
    expect(workspaceFrameMime(jpeg(0))).toBe("image/jpeg");
    expect(
      workspaceFrameMime(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe("image/png");
    expect(workspaceFrameMime(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(workspaceFrameMime(new TextEncoder().encode("GIF89a"))).toBeNull();
    for (const length of [0, 1, 2, 3, 4, 5, 255]) {
      const bytes = Uint8Array.from({ length }, (_, index) => (index * 37) & 255);
      expect(workspaceFrameBase64(bytes)).toBe(btoa(String.fromCharCode(...bytes)));
    }
  });

  it("splits MJPEG parts across chunks and discards a part that never ends", () => {
    const frames: Uint8Array[] = [];
    const parse = createMjpegFrameParser((frame) => frames.push(frame));
    const part = Uint8Array.from([0xff, 0xd8, 0xff, 1, 2, 0xff, 0xd9]);
    const header = new TextEncoder().encode("--frame\r\nContent-Type: image/jpeg\r\n\r\n");
    parse(header);
    parse(part.subarray(0, 4));
    parse(part.subarray(4));
    parse(Uint8Array.from([...header, ...part, ...header, 0xff, 0xd8]));
    parse(Uint8Array.from([0xff, 9, 0xff, 0xd9]));
    expect(frames).toEqual([part, part, Uint8Array.from([0xff, 0xd8, 0xff, 9, 0xff, 0xd9])]);
    parse(Uint8Array.from([0xff, 0xd8, 0xff]));
    parse(new Uint8Array(WORKSPACE_FRAME_MAX_BYTES + 1));
    parse(part);
    expect(frames).toHaveLength(4);
  });
});

describe("workspace frames binding", () => {
  const release = { pluginId: "t3/follow", releaseId: "1" };
  const config = (releaseId = "1") => ({
    environment: { environmentId: "env" },
    featurePlugins: [
      {
        pluginId: "t3/follow",
        releaseId,
        hostApiVersion: featureHostCompatibility.hostApiVersion,
        available: true,
        generation: "g1",
        operations: [],
      },
    ],
  });
  const access = {
    httpBase: "https://env.example/api/device-hub",
    wsBase: "wss://env.example/api/device-hub",
    query: { wsTicket: "secret" },
    credentials: false,
  };

  function bind(state: {
    readonly scopes?: ReadonlyArray<string>;
    readonly releaseId?: string;
    readonly tabs?: ReadonlyArray<string>;
    readonly sessions?: ReadonlyArray<typeof device>;
    readonly reconnecting?: "session" | "devices";
    readonly fetch?: (url: string) => Promise<{ status: number; body: unknown }>;
    readonly WebSocket?: unknown;
  }) {
    const registry = AtomRegistry.make();
    const fetched: string[] = [];
    const binding = createWorkspaceFramesBinding({
      registry,
      previewAccess: () => Atom.make(AsyncResult.success(access)),
      deviceAccess: () => Atom.make(AsyncResult.success(access)),
      fetch: (async (url: string) => {
        fetched.push(url);
        return state.fetch ? state.fetch(url) : { status: 404, body: null };
      }) as never,
      session: () =>
        Atom.make(
          state.reconnecting === "session"
            ? AsyncResult.initial()
            : AsyncResult.success({
                authenticated: true,
                scopes: state.scopes ?? ["orchestration:read"],
              } as never),
        ),
      config: () => Atom.make(config(state.releaseId)) as never,
      previewTabs: () => Atom.make({ tabs: (state.tabs ?? ["tab"]).map((tabId) => ({ tabId })) }),
      deviceState: () =>
        Atom.make(
          state.reconnecting === "devices"
            ? AsyncResult.initial()
            : AsyncResult.success({ sessions: state.sessions ?? [device] }),
        ),
      ...(state.WebSocket ? { WebSocket: state.WebSocket as never } : {}),
    });
    return { frames: binding("env", release), fetched };
  }

  it("permits a live resource only with the read grant, under the panel's running release", () => {
    expect(bind({}).frames.permitted(preview)).toBe(true);
    expect(bind({}).frames.permitted(device)).toBe(true);
    expect(bind({ scopes: [] }).frames.permitted(preview)).toBe(false);
    expect(bind({ releaseId: "2" }).frames.permitted(preview)).toBe(false);
    expect(bind({ tabs: [] }).frames.permitted(preview)).toBe(false);
    expect(bind({ sessions: [] }).frames.permitted(device)).toBe(false);
    expect(bind({}).frames.permitted({ ...device, platform: "android" })).toBe(false);
    expect(bind({}).frames.permitted({ ...preview, environmentId: "other" })).toBe(false);
    // Nothing known yet, as while reconnecting, waits instead of refusing.
    expect(bind({ reconnecting: "session" }).frames.permitted(preview)).toBe("waiting");
    expect(bind({ reconnecting: "devices" }).frames.permitted(device)).toBe("waiting");
    expect(bind({ reconnecting: "devices" }).frames.permitted(preview)).toBe(true);
  });

  it("reads an iOS simulator's MJPEG in host code and ends a refused stream", async () => {
    const part = Uint8Array.from([0xff, 0xd8, 0xff, 7, 0xff, 0xd9]);
    const chunks = [part.subarray(0, 3), part.subarray(3)];
    const { frames, fetched } = bind({
      fetch: async () => ({
        status: 200,
        body: {
          getReader: () => ({
            read: async () =>
              chunks.length > 0 ? { done: false, value: chunks.shift() } : { done: true },
          }),
        },
      }),
    });
    const ios = endingSink();
    frames.open(device, ios.sink, new AbortController().signal, () => {});
    expect(await ios.end).toBe("ended");
    expect(ios.received).toEqual([part]);
    // The ticket and the host stay in the host's own request; the page only ever sees bytes.
    expect(fetched).toEqual([
      "https://env.example/api/device-hub/vendor/serve-sim/helper/sim/stream.mjpeg?wsTicket=secret&hostId=host",
    ]);

    const refused = bind({ fetch: async () => ({ status: 401, body: null }) });
    const denied = endingSink();
    refused.frames.open(device, denied.sink, new AbortController().signal, () => {});
    expect(await denied.end).toBe("forbidden");
  });
  it("reads an Android screen's H.264 in host code, with keyframes asked only of the socket", async () => {
    const sockets: ControlledSocket[] = [];
    class ControlledSocket {
      binaryType = "blob";
      readyState = 0;
      sent: string[] = [];
      closed = false;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onclose: ((event: { code: number }) => void) | null = null;
      onerror: (() => void) | null = null;
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.closed = true;
      }
      open() {
        this.readyState = 1;
        this.onopen?.();
      }
    }
    const { frames } = bind({ WebSocket: ControlledSocket });
    const android = { ...device, platform: "android" } as const;
    const units: Array<{
      key: boolean;
      codec: string;
      timestamp: number | null;
      data: Uint8Array;
    }> = [];
    let control: { requestKeyframe: () => void } | null = null;
    const ended: string[] = [];
    const stop = new AbortController();
    frames.open(
      android,
      {
        frame: () => {},
        video: (next) => void units.push(next),
        end: (reason) => void ended.push(reason),
      },
      stop.signal,
      (next) => {
        control = next;
      },
    );
    await settle();
    const socket = sockets[0]!;
    // The ticket and host stay in the host's own socket address.
    expect(socket.url).toBe(
      "wss://env.example/api/device-hub/vendor/serve-emu/ws?device=sim&frame-meta=1&wsTicket=secret&hostId=host",
    );
    expect(socket.binaryType).toBe("arraybuffer");
    socket.open();
    const resetVideo = JSON.stringify({ type: "reset-video", ack: false });
    expect(socket.sent).toEqual([resetVideo]);

    const buffer = (bytes: Uint8Array) => bytes.slice().buffer;
    // A delta before any sequence parameters has no codec, so it is held back.
    socket.onmessage!({ data: buffer(unit(false, 1).data) });
    socket.onmessage!({ data: buffer(unit(true, 2).data) });
    socket.onmessage!({ data: buffer(unit(false, 3).data) });
    expect(units.map(({ key, codec }) => [key, codec])).toEqual([
      [true, "avc1.42e01f"],
      [false, "avc1.42e01f"],
    ]);
    // A framed packet's own key flag and timestamp are used as sent.
    const framed = new Uint8Array(16 + 6);
    const view = new DataView(framed.buffer);
    view.setUint32(0, 0x53454d55, false);
    view.setUint8(4, 1);
    view.setUint8(5, 0);
    view.setBigUint64(8, 4_000n, false);
    framed.set(unit(false, 4).data, 16);
    socket.onmessage!({ data: framed.buffer });
    expect(units.at(-1)).toMatchObject({ key: false, timestamp: 4_000 });

    // An encoder restart drops the old parameters and asks for a keyframe; so does the relay.
    socket.onmessage!({ data: JSON.stringify({ type: "video-session" }) });
    socket.onmessage!({ data: buffer(unit(false, 5).data) });
    expect(units).toHaveLength(3);
    control!.requestKeyframe();
    expect(socket.sent).toEqual([resetVideo, resetVideo, resetVideo]);

    stop.abort();
    expect(socket.closed).toBe(true);
    socket.onclose!({ code: 1006 });
    expect(ended).toEqual([]);

    // A policy close, or none before the socket opened, is a refusal; any other close is not.
    const refused = endingSink();
    frames.open(android, refused.sink, new AbortController().signal, () => {});
    await settle();
    sockets[1]!.onclose!({ code: 1006 });
    expect(await refused.end).toBe("forbidden");
    const dropped = endingSink();
    frames.open(android, dropped.sink, new AbortController().signal, () => {});
    await settle();
    sockets[2]!.open();
    sockets[2]!.onclose!({ code: 1011 });
    expect(await dropped.end).toBe("unavailable");
  });
});
