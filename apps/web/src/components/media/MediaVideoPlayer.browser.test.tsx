import { commands } from "@rstest/browser";
import { StrictMode } from "react";
import { describe, expect, it, rs } from "@rstest/core";

import { act, fakeTimers, render, stubGlobal, type Screen } from "../../../test/render";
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
    within(screen.container).getByLabelText("clip").dispatchEvent(new Event("loadedmetadata"));
  });
}

describe("MediaVideoPlayer", () => {
  it("cancels the metadata request when the player closes", async () => {
    await commands.tracePendingRequests();
    try {
      await using screen = await render(
        <StrictMode>
          <MediaVideoPlayer src="/__test-pending/video.mp4" label="clip" preload="metadata" />
        </StrictMode>,
      );
      const { requestId } = await commands.waitForPausedRequest(0);
      expect(requestId).toBeDefined();
      await expectVideoSrc(screen, "/__test-pending/video.mp4");
      await screen.unmount();
      expect(await commands.waitForRequestCancellation(requestId!)).toBe(1);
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

  it("pauses a picture-in-picture video only once nothing shows it", async () => {
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    await using screen = await render(<MediaVideoPlayer src="/clip.mp4" label="clip" />);
    const video = within(screen.container).getByLabelText<HTMLVideoElement>("clip");
    using _timers = fakeTimers();
    using pause = rs.spyOn(video, "pause");
    using hidden = rs.spyOn(document, "hidden", "get").mockReturnValue(true);
    using shown = rs.spyOn(document, "pictureInPictureElement", "get").mockReturnValue(video);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(pause).not.toHaveBeenCalled();

    // "Back to tab": Chromium sends the leave event while the tab still counts as hidden.
    shown.mockReturnValue(null);
    video.dispatchEvent(new Event("leavepictureinpicture"));
    hidden.mockReturnValue(false);
    rs.runAllTimers();
    expect(pause).not.toHaveBeenCalled();

    hidden.mockReturnValue(true);
    video.dispatchEvent(new Event("leavepictureinpicture"));
    rs.runAllTimers();
    expect(pause).toHaveBeenCalledOnce();
  });
});
