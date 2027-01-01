import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import { pluginRuntimeDelivery } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  workspacePanelHandlers,
  workspacePanelMount,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import type {
  WorkspaceFrameSink,
  WorkspaceVideoUnit,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanelFrames";
import type { ActivitySnapshot } from "@t3tools/plugin-api/ui";
import { describe, expect, it } from "@rstest/core";

import { relayedFrameSource, type RelayedDecoderFactory } from "./relayedFrames";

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
const unit = (key: boolean, tag: number, codec = "avc1.42e01f"): WorkspaceVideoUnit => ({
  key,
  codec,
  timestamp: tag,
  data: Uint8Array.from(
    key ? [0, 0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x65, tag] : [0, 0, 0, 1, 0x41, tag],
  ),
});

/** The production host and page client, with a controlled device stream behind the host. */
function connect() {
  const mount = workspacePanelMount({
    contributionId: "t3/follow/pane",
    release: { pluginId: "t3/follow", releaseId: "1" },
    activity,
    canReadFiles: false,
    attach: null,
    screens: true,
  })!;
  const streams: Array<{ sink: WorkspaceFrameSink; signal: AbortSignal }> = [];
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
        frames: {
          open: (_resource, sink, signal, control) => {
            control({ requestKeyframe: () => {} });
            streams.push({ sink, signal });
          },
          permitted: () => true,
        },
      }),
    send: (message) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.post({ _tag: "ready" });
  return { client, streams };
}

/** A decoder that outputs a drawn frame for each chunk the test releases, and fails on demand. */
function controlledDecoder() {
  const configured: string[] = [];
  const decoded: Array<{ type: string; timestamp: number }> = [];
  const decoders: Array<{
    fail: () => void;
    output: Parameters<RelayedDecoderFactory>[0]["output"];
    closed: boolean;
  }> = [];
  let queue = 0;
  const dequeued: Array<() => void> = [];
  let output: Parameters<RelayedDecoderFactory>[0]["output"] = () => {};
  const factory: RelayedDecoderFactory = (init) => {
    output = init.output;
    const entry = { fail: init.error, output: init.output, closed: false };
    decoders.push(entry);
    return {
      get state() {
        return entry.closed ? "closed" : "configured";
      },
      get decodeQueueSize() {
        return queue;
      },
      configure: ({ codec }) => void configured.push(codec),
      decode: (chunk) => {
        decoded.push({ type: chunk.type, timestamp: chunk.timestamp });
        queue++;
      },
      close: () => {
        entry.closed = true;
      },
      addEventListener: (_type, listener) => void dequeued.push(listener),
    };
  };
  /** Finishes the oldest queued chunk, drawing a frame of the given size. */
  const finish = (width: number, height: number) => {
    queue--;
    const frame = new OffscreenCanvas(width, height);
    frame.getContext("2d")!.fillRect(0, 0, width, height);
    output({ displayWidth: width, displayHeight: height, source: frame, close: () => {} });
    dequeued.splice(0).forEach((listener) => listener());
  };
  return { factory, configured, decoded, decoders, finish, queue: () => queue };
}

const flush = async () => {
  for (let index = 0; index < 50; index++) await Promise.resolve();
};

describe("relayed Android frames", () => {
  it("decodes from the first keyframe, holds the host back while decoding, and restarts on failure", async () => {
    const { client, streams } = connect();
    const decoder = controlledDecoder();
    const canvas = document.createElement("canvas");
    const statuses: string[] = [];
    let drawn = 0;
    const stop = relayedFrameSource(
      client,
      android,
      decoder.factory,
    )(canvas, {
      onFrame: () => void drawn++,
      onStatus: (status) => void statuses.push(status),
      onUnauthorized: () => {},
    });
    await flush();
    expect(streams).toHaveLength(1);
    const { sink } = streams[0]!;

    sink.video(unit(true, 1));
    await flush();
    expect(decoder.configured).toEqual(["avc1.42e01f"]);
    sink.video(unit(false, 2));
    await flush();
    sink.video(unit(false, 3));
    await flush();
    // Two chunks wait in the decoder, so the page takes nothing more until one finishes.
    expect(decoder.decoded.map(({ timestamp }) => timestamp)).toEqual([1, 2, 3]);
    sink.video(unit(false, 4));
    await flush();
    expect(decoder.decoded).toHaveLength(3);
    decoder.finish(4, 3);
    await flush();
    expect([canvas.width, canvas.height]).toEqual([4, 3]);
    expect(drawn).toBe(1);
    expect(decoder.decoded.map(({ type }) => type)).toEqual(["key", "delta", "delta", "delta"]);

    // A new keyframe at a new size reconfigures the decoder.
    decoder.finish(4, 3);
    decoder.finish(4, 3);
    decoder.finish(4, 3);
    await flush();
    sink.video(unit(true, 5, "avc1.640028"));
    await flush();
    expect(decoder.configured).toEqual(["avc1.42e01f", "avc1.640028"]);
    expect(decoder.decoders[0]!.closed).toBe(true);

    // The decoder fails: the page ends this watch and opens a new one, so the host starts a fresh
    // stream from a keyframe; deltas on it are ignored until that keyframe arrives.
    decoder.decoders.at(-1)!.fail();
    await flush();
    expect(streams[0]!.signal.aborted).toBe(true);
    expect(streams).toHaveLength(2);
    expect(statuses).toEqual(["connecting", "connecting"]);
    const decodedBefore = decoder.decoded.length;
    streams[1]!.sink.video(unit(false, 6));
    await flush();
    expect(decoder.decoded).toHaveLength(decodedBefore);
    streams[1]!.sink.video(unit(true, 7));
    await flush();
    expect(decoder.decoded.at(-1)).toEqual({ type: "key", timestamp: 7 });

    stop();
    await flush();
    expect(streams[1]!.signal.aborted).toBe(true);
    expect(decoder.decoders.at(-1)!.closed).toBe(true);
  });

  it("ignores a replaced decoder that reports after the page restarted the watch", async () => {
    const { client, streams } = connect();
    const decoder = controlledDecoder();
    const statuses: string[] = [];
    let drawn = 0;
    relayedFrameSource(
      client,
      android,
      decoder.factory,
    )(document.createElement("canvas"), {
      onFrame: () => void drawn++,
      onStatus: (status) => void statuses.push(status),
      onUnauthorized: () => {},
    });
    await flush();
    streams[0]!.sink.video(unit(true, 1));
    await flush();
    const replaced = decoder.decoders[0]!;
    replaced.fail();
    await flush();
    expect(streams).toHaveLength(2);

    // Late reports from the closed decoder neither restart the new watch nor paint.
    replaced.fail();
    const late = new OffscreenCanvas(2, 2);
    let closed = false;
    replaced.output({
      displayWidth: 2,
      displayHeight: 2,
      source: late,
      close: () => void (closed = true),
    });
    await flush();
    expect(streams).toHaveLength(2);
    expect(streams[1]!.signal.aborted).toBe(false);
    expect(drawn).toBe(0);
    expect(closed).toBe(true);
    expect(statuses).toEqual(["connecting", "connecting"]);
  });

  it("gives the screen up after repeated decoder failures with nothing drawn", async () => {
    const { client, streams } = connect();
    const decoder = controlledDecoder();
    const statuses: string[] = [];
    relayedFrameSource(
      client,
      android,
      decoder.factory,
    )(document.createElement("canvas"), {
      onFrame: () => {},
      onStatus: (status) => void statuses.push(status),
      onUnauthorized: () => {},
    });
    for (let attempt = 0; attempt < 4; attempt++) {
      await flush();
      streams.at(-1)!.sink.video(unit(true, attempt));
      await flush();
      decoder.decoders.at(-1)!.fail();
    }
    await flush();
    expect(statuses.at(-1)).toBe("unavailable");
    expect(streams).toHaveLength(4);
    expect(streams.every(({ signal }) => signal.aborted)).toBe(true);
  });
});
