import {
  EnvironmentId,
  PLUGIN_PREVIEW_MAX_FRAME_BYTES,
  PLUGIN_PREVIEW_OBSERVATION_HEADER,
  ThreadId,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createPluginPreviewImageClient } from "./pluginPreviewImage.ts";

const observation = {
  mediaId: "image-1",
  sequence: 1,
  capturedAt: "2026-12-01T00:00:00.000Z",
  width: 640,
  height: 360,
  purpose: "agent",
};
const imageResponse = (bytes = new Uint8Array([137, 80, 78, 71])) =>
  new Response(bytes, {
    headers: {
      "content-type": "image/png",
      [PLUGIN_PREVIEW_OBSERVATION_HEADER]: encodeURIComponent(JSON.stringify(observation)),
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
  onFrame: vi.fn(),
  onStatus: vi.fn(),
  onUnauthorized: vi.fn(),
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe("scoped plugin preview image transport", () => {
  it("fetches the selected remote media with its ticket and reports the exact image observation", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(imageResponse());
    vi.stubGlobal("fetch", fetcher);
    const callbacks = options();
    const client = createPluginPreviewImageClient(callbacks);
    await vi.advanceTimersByTimeAsync(0);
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
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("keeps one pending request and ignores a frame arriving after the view closes", async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<Response>();
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(pending.promise);
    vi.stubGlobal("fetch", fetcher);
    const callbacks = options();
    const client = createPluginPreviewImageClient(callbacks);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    client.stop();
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    pending.resolve(imageResponse());
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onFrame).not.toHaveBeenCalled();
  });
  it("renews failed authorization once without replaying an operation", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetcher);
    const callbacks = options();
    const client = createPluginPreviewImageClient(callbacks);
    await vi.advanceTimersByTimeAsync(5000);
    expect(callbacks.onUnauthorized).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(callbacks.onStatus).toHaveBeenLastCalledWith("forbidden");
    client.stop();
  });
  it("rejects oversized streamed bodies before handing bytes to the renderer", async () => {
    vi.useFakeTimers();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(imageResponse(new Uint8Array(PLUGIN_PREVIEW_MAX_FRAME_BYTES + 1)));
    vi.stubGlobal("fetch", fetcher);
    const callbacks = options();
    const client = createPluginPreviewImageClient(callbacks);
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onFrame).not.toHaveBeenCalled();
    expect(callbacks.onStatus).toHaveBeenLastCalledWith("capture-failed");
    client.stop();
  });
  it("does not capture while hidden and cancels in-flight work when hidden", async () => {
    vi.useFakeTimers();
    const visibility = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    vi.stubGlobal("document", visibility);
    const pending = Promise.withResolvers<Response>();
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(pending.promise);
    vi.stubGlobal("fetch", fetcher);
    const callbacks = options();
    const client = createPluginPreviewImageClient(callbacks);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetcher).not.toHaveBeenCalled();
    visibility.visibilityState = "visible";
    visibility.dispatchEvent(new Event("visibilitychange"));
    expect(fetcher).toHaveBeenCalledTimes(1);
    visibility.visibilityState = "hidden";
    visibility.dispatchEvent(new Event("visibilitychange"));
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    pending.resolve(imageResponse());
    await vi.advanceTimersByTimeAsync(5000);
    expect(callbacks.onFrame).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    client.stop();
  });
});
