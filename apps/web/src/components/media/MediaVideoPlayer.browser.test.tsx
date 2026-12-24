import { commands } from "@rstest/browser";
import { StrictMode } from "react";
import { describe, expect, it, rs } from "@rstest/core";

import { act, render, stubGlobal, type Screen } from "../../../test/render";
import { MediaVideoPlayer } from "./MediaVideoPlayer";
import { within } from "@testing-library/dom";

// The observer never reports the video as visible, so it keeps preload="none" and never
// requests these fake URLs; the test fires the media events itself.
class HiddenIntersectionObserver {
  observe() {}
  disconnect() {}
}

function expectVideoSrc(screen: Screen, src: string) {
  return expect.element(screen.getByLabel("clip")).toHaveAttribute("src", src);
}

async function loadMetadata(screen: Screen) {
  await act(() => {
    within(screen.container)
      .getByLabelText("clip", { exact: false })
      .dispatchEvent(new Event("loadedmetadata"));
  });
}

describe("MediaVideoPlayer", () => {
  it("cancels the metadata request when the player closes", async () => {
    const paused = rs.fn<(event: { networkId?: string }) => void>();
    const failed = rs.fn();
    await commands.traceRequests("*/pending-video.mp4");
    try {
      await using screen = await render(
        <StrictMode>
          <MediaVideoPlayer src="/pending-video.mp4" label="clip" preload="metadata" />
        </StrictMode>,
      );
      await rs.waitFor(async () => {
        for (const event of await commands.takePausedRequests()) paused(event);
        expect(paused).toHaveBeenCalledTimes(1);
      });
      const requestId = paused.mock.calls[0]![0].networkId;
      expect(requestId).toBeDefined();
      await expectVideoSrc(screen, "/pending-video.mp4");
      await screen.unmount();
      await rs.waitFor(async () => {
        for (const event of await commands.takeFailedRequests()) failed(event);
        expect(failed).toHaveBeenCalledWith(expect.objectContaining({ requestId, canceled: true }));
      });
    } finally {
      await commands.stopTracingRequests();
    }
  });

  it("keeps a loaded paused video when only its URL is re-signed", async () => {
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    await using screen = await render(
      <MediaVideoPlayer src="/asset/first/clip.mp4" label="clip" revision="file-1" />,
    );
    await loadMetadata(screen);

    await screen.rerender(
      <MediaVideoPlayer src="/asset/renewed/clip.mp4" label="clip" revision="file-1" />,
    );
    await expectVideoSrc(screen, "/asset/first/clip.mp4");

    await screen.rerender(
      <MediaVideoPlayer src="/asset/changed/clip.mp4" label="clip" revision="file-2" />,
    );
    await expectVideoSrc(screen, "/asset/changed/clip.mp4");

    // A second re-sign while the changed file is still loading must not restart that load.
    await screen.rerender(
      <MediaVideoPlayer src="/asset/changed-renewed/clip.mp4" label="clip" revision="file-2" />,
    );
    await expectVideoSrc(screen, "/asset/changed/clip.mp4");
  });
});
