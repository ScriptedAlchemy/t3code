import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

const mocks = rs.hoisted(() => ({ createPlayer: rs.fn() }));
rs.mock("expo-video", () => ({ createVideoPlayer: mocks.createPlayer }));

let thumbnails: typeof import("./videoThumbnails");
const frame = { width: 480, height: 270 };
const player = () => {
  const listeners = new Set<(event: { source: unknown }) => void>();
  const attach = () => listeners.forEach((listener) => listener({ source: {} }));
  return {
    attach,
    addListener: rs.fn((_event: string, listener: (event: { source: unknown }) => void) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    }),
    replaceAsync: rs.fn(async (): Promise<void> => queueMicrotask(attach)),
    generateThumbnailsAsync: rs.fn(async () => [frame]),
    release: rs.fn(),
  };
};
const source = () => ({ uri: "file:///clip.mp4", dispose: rs.fn() });

beforeEach(async () => {
  rs.resetModules();
  mocks.createPlayer.mockReset().mockImplementation(player);
  thumbnails = await import("./videoThumbnails");
});

afterEach(() => {
  rs.useRealTimers();
});

describe("video thumbnails", () => {
  it("serializes decoding and skips queued requests that scroll out of view", async () => {
    const started = Promise.withResolvers<void>();
    const generated = Promise.withResolvers<(typeof frame)[]>();
    const first = player();
    first.generateThumbnailsAsync.mockImplementation(() => {
      started.resolve();
      return generated.promise;
    });
    mocks.createPlayer.mockReturnValueOnce(first);
    const firstRequest = thumbnails.loadVideoThumbnail(
      "first",
      async () => source(),
      new AbortController().signal,
    );
    await started.promise;
    const removed = new AbortController();
    const skipped = rs.fn(async () => source());
    const queued = thumbnails.loadVideoThumbnail("removed", skipped, removed.signal);
    const next = rs.fn(async () => source());
    const nextRequest = thumbnails.loadVideoThumbnail("next", next, new AbortController().signal);
    expect(next).not.toHaveBeenCalled();
    removed.abort();
    generated.resolve([frame]);
    expect(await firstRequest).toBe(frame);
    expect(await queued).toBeNull();
    expect(await nextRequest).toBe(frame);
    expect(skipped).not.toHaveBeenCalled();
    expect(first.release).toHaveBeenCalledTimes(1);
  });

  it("gives up on an item that never attaches without holding up the next request", async () => {
    rs.useFakeTimers();
    const first = player();
    const subscriptions: Array<{ remove: ReturnType<typeof rs.fn> }> = [];
    first.addListener.mockImplementation(() => {
      const subscription = { remove: rs.fn() };
      subscriptions.push(subscription);
      return subscription;
    });
    first.replaceAsync.mockImplementation(async () => {});
    mocks.createPlayer.mockReturnValueOnce(first);
    const file = source();
    const stuck = thumbnails.loadVideoThumbnail(
      "never-attached",
      async () => file,
      new AbortController().signal,
    );
    const next = thumbnails.loadVideoThumbnail(
      "next",
      async () => source(),
      new AbortController().signal,
    );
    await rs.advanceTimersByTimeAsync(15_000);
    expect(await stuck).toBeNull();
    expect(first.generateThumbnailsAsync).not.toHaveBeenCalled();
    expect(subscriptions[0]!.remove).toHaveBeenCalledTimes(1);
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(file.dispose).toHaveBeenCalledTimes(1);
    expect(await next).toBe(frame);
  });
});
