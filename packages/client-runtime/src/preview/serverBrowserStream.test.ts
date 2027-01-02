import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

import { PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE } from "@t3tools/contracts/preview";

import {
  createPreviewStreamClient,
  previewStreamShortcutEditsInput,
  type PreviewStreamControl,
} from "./serverBrowserStream.ts";

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static current: FakeSocket;
  readyState = 1;
  binaryType = "";
  readonly sent: string[] = [];
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.current = this;
  }
  send(value: string) {
    this.sent.push(value);
  }
  close() {
    this.readyState = 3;
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  control(value: PreviewStreamControl) {
    this.message(JSON.stringify({ type: "control", ...value }));
  }
}

const target = {
  access: {
    httpBase: "http://preview.test/api/preview-stream",
    wsBase: "ws://preview.test/api/preview-stream",
    query: {},
    credentials: true,
  },
  threadId: "thread",
  tabId: "tab",
  maxWidth: 800,
  maxHeight: 600,
};

describe("preview stream control", () => {
  beforeEach(() => rs.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => {
    rs.unstubAllGlobals();
  });
  const connect = () => {
    const onFrame = rs.fn();
    const onControl = rs.fn();
    const client = createPreviewStreamClient(target, {
      onFrame,
      onControl,
      onViewport: rs.fn(),
      onConnectedChange: rs.fn(),
      onUnauthorized: rs.fn(),
    });
    return { client, socket: FakeSocket.current, onFrame, onControl };
  };
  const agent: PreviewStreamControl = {
    canOperate: true,
    controller: "agent",
    generation: 1,
    dialog: null,
  };

  it("pauses and resumes frame streaming regardless of control and syncs pause across open/reconnect", () => {
    rs.useFakeTimers();
    try {
      const onFrame = rs.fn();
      const client = createPreviewStreamClient(
        { ...target, paused: true },
        {
          onFrame,
          onControl: rs.fn(),
          onViewport: rs.fn(),
          onConnectedChange: rs.fn(),
          onUnauthorized: rs.fn(),
        },
      );
      const firstSocket = FakeSocket.current;
      expect(new URL(firstSocket.url).searchParams.get("paused")).toBe("true");
      firstSocket.readyState = 0; // CONNECTING
      client.setPaused(false);
      expect(firstSocket.sent).toEqual([]);
      firstSocket.readyState = FakeSocket.OPEN;
      firstSocket.dispatchEvent(new Event("open"));
      expect(firstSocket.sent).toEqual(['{"type":"resume"}']);

      // Read-only / non-controlling viewers can pause and resume their own stream.
      firstSocket.control({ ...agent, canOperate: false });
      client.setPaused(true);
      expect(firstSocket.sent).toEqual(['{"type":"resume"}', '{"type":"pause"}']);

      // In-flight binary frames arriving while paused are acked without painting.
      firstSocket.message(new ArrayBuffer(4));
      expect(onFrame).not.toHaveBeenCalled();
      expect(firstSocket.sent).toEqual(['{"type":"resume"}', '{"type":"pause"}', '{"type":"ack"}']);

      // Reconnecting while paused includes paused=true on the new WebSocket URL.
      firstSocket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      rs.advanceTimersByTime(500);
      expect(FakeSocket.current).not.toBe(firstSocket);
      expect(new URL(FakeSocket.current.url).searchParams.get("paused")).toBe("true");
      client.stop();
    } finally {
      rs.useRealTimers();
    }
  });

  it("changes the frame cap in place only on a server that supports it", () => {
    rs.useFakeTimers();
    try {
      const { client, socket } = connect();
      socket.control(agent);
      // An older server never says it supports the message, so the caller must reconnect.
      expect(client.setFrameCap(1200, 900)).toBe(false);
      expect(socket.sent).toEqual([]);

      socket.message(JSON.stringify({ type: "frameCapSupported" }));
      expect(client.setFrameCap(1600, 1200)).toBe(true);
      expect(socket.sent).toEqual(['{"type":"frameCap","maxWidth":1600,"maxHeight":1200}']);
      expect(client.setFrameCap(1600, 1200)).toBe(true);
      expect(socket.sent).toHaveLength(1);

      socket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      rs.advanceTimersByTime(500);
      const params = new URL(FakeSocket.current.url).searchParams;
      expect([params.get("maxWidth"), params.get("maxHeight")]).toEqual(["1600", "1200"]);
      // Support is per connection.
      expect(client.setFrameCap(1800, 1300)).toBe(false);
      client.stop();
    } finally {
      rs.useRealTimers();
    }
  });

  it("paints the latest frame an older server sent while paused on resume, never across reconnects", () => {
    rs.useFakeTimers();
    try {
      const { client, socket, onFrame } = connect();
      const frame = (value: number) => new Uint8Array([value]).buffer;
      const first = frame(1);
      socket.message(first);
      client.setPaused(true);
      // An older server ignores pause and keeps streaming; every frame is still acked.
      socket.message(frame(9));
      const second = frame(2);
      socket.message(second);
      expect(onFrame).toHaveBeenCalledTimes(1);
      expect(socket.sent.filter((sent) => sent === '{"type":"ack"}')).toHaveLength(3);
      client.setPaused(false);
      expect(onFrame).toHaveBeenNthCalledWith(2, second);
      client.setPaused(true);
      client.setPaused(false);
      expect(onFrame).toHaveBeenCalledTimes(2);

      client.setPaused(true);
      socket.message(frame(3));
      socket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      rs.advanceTimersByTime(500);
      client.setPaused(false);
      expect(onFrame).toHaveBeenCalledTimes(2);

      client.setPaused(true);
      FakeSocket.current.message(frame(4));
      client.stop();
      client.setPaused(false);
      expect(onFrame).toHaveBeenCalledTimes(2);
    } finally {
      rs.useRealTimers();
    }
  });

  it("keeps read-only frames flowing while refusing takeover and every mutation", () => {
    const { client, socket, onFrame } = connect();
    socket.control({ ...agent, canOperate: false });
    const frame = new ArrayBuffer(3);
    socket.message(frame);
    expect(onFrame).toHaveBeenCalledWith(frame);
    expect(client.send({ type: "takeControl" })).toBe(false);
    expect(client.send({ type: "resize", width: 390, height: 844 })).toBe(false);
    expect(client.send({ type: "reload" })).toBe(false);
    expect(socket.sent).toEqual(['{"type":"ack"}']);
    client.stop();
  });

  it.each([{ type: "navigate", url: "https://example.com/" }, { type: "reload" }] as const)(
    "sends one $type command after the control acknowledgement",
    async (input) => {
      const { client, socket } = connect();
      try {
        socket.control(agent);
        const { signal } = new AbortController();
        const run = () => client.send(input);
        const first = client.withControl(signal, run);
        expect(await client.withControl(signal, run)).toBe(false);
        expect(socket.sent).toEqual(['{"type":"takeControl"}']);

        const grant = { ...agent, controller: "you", generation: 2 } as const;
        socket.control(grant);
        expect(await client.withControl(signal, run)).toBe(false);
        expect(await first).toBe(true);
        expect(socket.sent).toEqual(['{"type":"takeControl"}', JSON.stringify(input)]);

        expect(await client.withControl(signal, run)).toBe(true);
        expect(socket.sent).toEqual([
          '{"type":"takeControl"}',
          JSON.stringify(input),
          JSON.stringify(input),
        ]);
      } finally {
        client.stop();
      }
    },
  );

  it.each([
    "abort",
    "abort after grant",
    "permission loss",
    "another viewer",
    "disconnect",
    "stop",
    "timeout",
  ] as const)("discards the pending action on %s", async (ending) => {
    rs.useFakeTimers();
    const { client, socket } = connect();
    try {
      socket.control(agent);
      const lifetime = new AbortController();
      const pending = client.withControl(lifetime.signal, () => client.send({ type: "reload" }));
      const grant = { ...agent, controller: "you", generation: 2 } as const;
      switch (ending) {
        case "abort after grant":
          socket.control(grant);
          lifetime.abort();
          break;
        case "abort":
          lifetime.abort();
          break;
        case "permission loss":
          socket.control({ ...agent, canOperate: false });
          break;
        case "another viewer":
          socket.control({ ...grant, controller: "another-viewer" });
          break;
        case "disconnect":
          socket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
          rs.advanceTimersByTime(500);
          break;
        case "stop":
          client.stop();
          break;
        case "timeout":
          rs.advanceTimersToNextTimer();
          break;
      }
      expect(await pending).toBe(false);
      socket.control(grant);
      expect(socket.sent).toEqual(['{"type":"takeControl"}']);
      if (ending === "disconnect") {
        expect(FakeSocket.current).not.toBe(socket);
        FakeSocket.current.control(grant);
        expect(FakeSocket.current.sent).toEqual([]);
      }
    } finally {
      client.stop();
      rs.useRealTimers();
    }
  });

  it("revokes input immediately on release and exposes pending dialog state", () => {
    const { client, socket, onControl } = connect();
    const owned = {
      ...agent,
      controller: "you" as const,
      dialog: { type: "prompt", message: "Name?", defaultValue: "initial" },
    };
    socket.control(owned);
    expect(onControl).toHaveBeenLastCalledWith(owned);
    expect(client.send({ type: "dialog", accept: true, promptText: "answer" })).toBe(true);
    expect(client.send({ type: "releaseControl" })).toBe(true);
    socket.control({ ...agent, generation: 2 });
    expect(client.send({ type: "text", text: "late input" })).toBe(false);
    expect(client.send({ type: "dialog", accept: false })).toBe(false);
    client.stop();
  });
});

describe("preview stream downloads", () => {
  beforeEach(() => rs.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => {
    rs.unstubAllGlobals();
  });

  it("reports why the server's browser cannot start and does not reconnect", () => {
    rs.useFakeTimers();
    try {
      const onUnavailable = rs.fn();
      const onUnauthorized = rs.fn();
      createPreviewStreamClient(target, {
        onFrame: rs.fn(),
        onControl: rs.fn(),
        onViewport: rs.fn(),
        onConnectedChange: rs.fn(),
        onUnauthorized,
        onUnavailable,
      });
      const socket = FakeSocket.current;
      const reason = "T3 is installing its headless browser (unpacking). Try again in a minute.";
      socket.message(JSON.stringify({ type: "unavailable", message: reason }));
      socket.dispatchEvent(
        Object.assign(new Event("close"), {
          code: PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
          reason: "truncated",
        }),
      );
      rs.advanceTimersByTime(10_000);
      expect(onUnavailable).toHaveBeenCalledWith(reason);
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(FakeSocket.current).toBe(socket);
    } finally {
      rs.useRealTimers();
    }
  });

  it("offers a download at a URL carrying the stream's ticket", () => {
    const onDownload = rs.fn();
    createPreviewStreamClient(
      {
        ...target,
        access: { ...target.access, query: { wsTicket: "ticket" }, credentials: false },
      },
      {
        onFrame: rs.fn(),
        onDownload,
        onViewport: rs.fn(),
        onConnectedChange: rs.fn(),
        onUnauthorized: rs.fn(),
      },
    );
    FakeSocket.current.message(
      JSON.stringify({ type: "download", id: "d1", fileName: "a b.csv", sizeBytes: 3 }),
    );
    expect(onDownload).toHaveBeenCalledExactlyOnceWith({
      fileName: "a b.csv",
      sizeBytes: 3,
      url: "http://preview.test/api/preview-stream/download?threadId=thread&tabId=tab&id=d1&wsTicket=ticket",
    });
  });
});

describe("previewStreamShortcutEditsInput", () => {
  it.each([
    { layout: "Russian", key: "я", code: "KeyZ", edits: true },
    { layout: "Dvorak", key: "z", code: "Slash", edits: true },
    { layout: "German", key: "y", code: "KeyZ", edits: false },
  ])("finds undo by the $layout layout's Z ($key on $code)", ({ key, code, edits }) => {
    const event = { key, code, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
    expect(previewStreamShortcutEditsInput(event)).toBe(edits);
  });
});
