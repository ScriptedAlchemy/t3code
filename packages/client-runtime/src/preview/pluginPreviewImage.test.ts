import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PLUGIN_PREVIEW_MAX_FRAME_BYTES,
  PLUGIN_PREVIEW_OBSERVATION_HEADER,
  type PluginPreviewSession,
} from "@t3tools/contracts/pluginPreview";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { agentPreviewPoint, createPluginPreviewViewerAtoms } from "../state/pluginPreviews.ts";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { createPluginPreviewImageClient } from "./pluginPreviewImage.ts";

const observation = {
  mediaId: "image-1",
  sequence: 1,
  capturedAt: "2026-12-01T00:00:00.000Z",
  width: 640,
  height: 360,
  purpose: "agent" as const,
};
const imageResponse = (bytes = new Uint8Array([137, 80, 78, 71]), frame = observation) =>
  new Response(bytes, {
    headers: {
      "content-type": "image/png",
      [PLUGIN_PREVIEW_OBSERVATION_HEADER]: encodeURIComponent(JSON.stringify(frame)),
    },
  });
const options = () => ({
  input: {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    sessionId: "session",
    incarnation: "incarnation",
  },
  access: {
    httpBase: "https://remote.example/prefix/api/plugin-preview",
    wsBase: "wss://remote.example/prefix/api/plugin-preview",
    credentials: false,
    query: { wsTicket: "private-ticket" },
  },
  onFrame: rs.fn(),
  onStatus: rs.fn(),
  onUnauthorized: rs.fn(),
});
afterEach(() => {
  rs.unstubAllGlobals();
  rs.useRealTimers();
});
describe("scoped plugin preview image transport", () => {
  it("fetches the selected remote media with its ticket and reports the exact image observation", async () => {
    rs.useFakeTimers();
    const fetcher = rs.fn<typeof fetch>().mockResolvedValueOnce(imageResponse());
    rs.stubGlobal("fetch", fetcher);
    const callbacks = options();
    const client = createPluginPreviewImageClient(callbacks);
    await rs.advanceTimersByTimeAsync(0);
    const url = new URL(String(fetcher.mock.calls[0]?.[0]));
    expect(url.origin + url.pathname).toBe(callbacks.access.httpBase + "/frame");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ...callbacks.input,
      ...callbacks.access.query,
    });
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ credentials: "omit", cache: "no-store" });
    expect(callbacks.onFrame.mock.calls[0]?.[0].observation).toEqual(observation);
    expect(callbacks.onStatus).toHaveBeenLastCalledWith("live");
    client.stop();
    await rs.advanceTimersByTimeAsync(1000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("keeps one pending request and ignores a frame arriving after the view closes", async () => {
    rs.useFakeTimers();
    const pending = Promise.withResolvers<Response>();
    const fetcher = rs.fn<typeof fetch>().mockReturnValue(pending.promise);
    rs.stubGlobal("fetch", fetcher);
    const callbacks = options();
    const client = createPluginPreviewImageClient(callbacks);
    await rs.advanceTimersByTimeAsync(5000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    client.stop();
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    pending.resolve(imageResponse());
    await rs.advanceTimersByTimeAsync(0);
    expect(callbacks.onFrame).not.toHaveBeenCalled();
  });
  it("renews failed authorization once without replaying an operation", async () => {
    rs.useFakeTimers();
    const fetcher = rs.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
    rs.stubGlobal("fetch", fetcher);
    const callbacks = options();
    const client = createPluginPreviewImageClient(callbacks);
    await rs.advanceTimersByTimeAsync(5000);
    expect(callbacks.onUnauthorized).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(callbacks.onStatus).toHaveBeenLastCalledWith("forbidden");
    client.stop();
  });
  it("rejects oversized streamed bodies before handing bytes to the renderer", async () => {
    rs.useFakeTimers();
    const fetcher = rs
      .fn<typeof fetch>()
      .mockResolvedValueOnce(imageResponse(new Uint8Array(PLUGIN_PREVIEW_MAX_FRAME_BYTES + 1)));
    rs.stubGlobal("fetch", fetcher);
    const callbacks = options();
    const client = createPluginPreviewImageClient(callbacks);
    await rs.advanceTimersByTimeAsync(0);
    expect(callbacks.onFrame).not.toHaveBeenCalled();
    expect(callbacks.onStatus).toHaveBeenLastCalledWith("capture-failed");
    client.stop();
  });
  it("does not capture while hidden and cancels in-flight work when hidden", async () => {
    rs.useFakeTimers();
    const visibility = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    rs.stubGlobal("document", visibility);
    const pending = Promise.withResolvers<Response>();
    const fetcher = rs.fn<typeof fetch>().mockReturnValue(pending.promise);
    rs.stubGlobal("fetch", fetcher);
    const callbacks = options();
    const client = createPluginPreviewImageClient(callbacks);
    await rs.advanceTimersByTimeAsync(5000);
    expect(fetcher).not.toHaveBeenCalled();
    visibility.visibilityState = "visible";
    visibility.dispatchEvent(new Event("visibilitychange"));
    expect(fetcher).toHaveBeenCalledTimes(1);
    visibility.visibilityState = "hidden";
    visibility.dispatchEvent(new Event("visibilitychange"));
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    pending.resolve(imageResponse());
    await rs.advanceTimersByTimeAsync(5000);
    expect(callbacks.onFrame).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    client.stop();
  });
});

describe("plugin preview viewer lifetime", () => {
  it("fetches a mirrored observation once and never overlays a click on the wrong image", async () => {
    rs.useFakeTimers();
    const { access, input } = options();
    const mediaAccess = Atom.make(AsyncResult.success(access));
    const session = {
      ...input,
      observation,
      agentView: { click: null },
    } as unknown as PluginPreviewSession;
    const sessions = Atom.make<ReadonlyArray<PluginPreviewSession>>([session]);
    const nextImage = { ...observation, mediaId: "image-2", sequence: 2 };
    const fetchFrame = rs
      .fn<typeof fetch>()
      .mockResolvedValueOnce(imageResponse())
      .mockResolvedValueOnce(imageResponse(undefined, nextImage));
    const atom = createPluginPreviewViewerAtoms({
      access: () => mediaAccess,
      sessions: () => () => sessions,
      display: () => ({ image: "window" }),
      fetchFrame,
    })(input);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    try {
      await rs.advanceTimersByTimeAsync(2000);
      const clicked = { ...session, agentView: { click: { x: 0.25, y: 0.75 } } };
      registry.set(sessions, [clicked]);
      await rs.advanceTimersByTimeAsync(1000);
      expect(fetchFrame).toHaveBeenCalledTimes(1);
      expect(agentPreviewPoint(clicked, registry.get(atom).frame!.observation)).toEqual({
        left: "25%",
        top: "75%",
      });
      expect(agentPreviewPoint(clicked, observation, 1)).toEqual({ left: "25%", top: "64.0625%" });
      const next = { ...clicked, observation: nextImage };
      expect(agentPreviewPoint(next, registry.get(atom).frame!.observation)).toBeNull();
      registry.set(sessions, [next]);
      await rs.advanceTimersByTimeAsync(0);
      expect(fetchFrame).toHaveBeenCalledTimes(2);
      expect(registry.get(atom).frame?.observation).toEqual(nextImage);
    } finally {
      unmount();
      registry.dispose();
    }
  });

  it.each([
    [401, "forbidden"],
    [403, "forbidden"],
    [404, "ended"],
    [410, "ended"],
  ] as const)("removes the rendered frame when HTTP %i closes access", async (status, expected) => {
    rs.useFakeTimers();
    const { access, input } = options();
    const mediaAccess = Atom.make(AsyncResult.success({ ...access, credentials: true }));
    const dispose = rs.fn();
    const fetchFrame = rs
      .fn<typeof fetch>()
      .mockResolvedValueOnce(imageResponse())
      .mockResolvedValue(new Response(null, { status }));
    const atom = createPluginPreviewViewerAtoms({
      access: () => mediaAccess,
      display: () => ({ image: "rendered-frame", dispose }),
      fetchFrame,
    })(input);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    try {
      await rs.advanceTimersByTimeAsync(0);
      expect(registry.get(atom)).toMatchObject({
        status: "live",
        frame: { image: "rendered-frame" },
      });
      await rs.advanceTimersByTimeAsync(1000);
      expect(registry.get(atom)).toEqual({ status: expected, frame: null });
      expect(dispose).toHaveBeenCalledTimes(1);
      await rs.advanceTimersByTimeAsync(5000);
      expect(fetchFrame).toHaveBeenCalledTimes(2);
    } finally {
      unmount();
      registry.dispose();
    }
  });

  it.each([false, true])("renews once, with recovery=%s on the fresh ticket", async (recover) => {
    rs.useFakeTimers();
    const { access, input } = options();
    let tickets = 0;
    const mediaAccess = Atom.make(() =>
      AsyncResult.success({
        ...access,
        query: { wsTicket: String(++tickets) },
      }),
    );
    const denied = () => new Response(null, { status: 401 });
    const fetchFrame = rs
      .fn<typeof fetch>()
      .mockResolvedValueOnce(denied())
      .mockResolvedValueOnce(recover ? imageResponse() : denied())
      .mockResolvedValue(denied());
    const atom = createPluginPreviewViewerAtoms({
      access: () => mediaAccess,
      display: () => ({ image: "rendered-frame" }),
      fetchFrame,
    })(input);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    try {
      await rs.advanceTimersByTimeAsync(0);
      expect(fetchFrame).toHaveBeenCalledTimes(2);
      expect(new URL(String(fetchFrame.mock.calls[1]?.[0])).searchParams.get("wsTicket")).toBe("2");
      expect(registry.get(atom).status).toBe(recover ? "live" : "forbidden");
      await rs.advanceTimersByTimeAsync(5000);
      expect(fetchFrame).toHaveBeenCalledTimes(recover ? 4 : 2);
      expect(registry.get(atom)).toEqual({ status: "forbidden", frame: null });
    } finally {
      unmount();
      registry.dispose();
    }
  });
});
