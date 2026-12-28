import { commands } from "@rstest/browser";
import { describe, expect, it, rs } from "@rstest/core";
import { StrictMode } from "react";

import { act, render } from "../../../test/render";
import { AudioPreview } from "./AudioPreview";

describe("AudioPreview", () => {
  it("cancels the metadata request when an audio chip closes", async () => {
    const paused = rs.fn<(event: { networkId?: string }) => void>();
    const failed = rs.fn();
    await commands.traceRequests("*/pending-audio.mp3");
    try {
      await using screen = await render(
        <StrictMode>
          <AudioPreview src="/pending-audio.mp3" name="pending-audio.mp3" compact />
        </StrictMode>,
      );
      await rs.waitFor(async () => {
        for (const event of await commands.takePausedRequests()) paused(event);
        expect(paused).toHaveBeenCalledTimes(1);
      }, 10_000);
      const requestId = paused.mock.calls[0]![0].networkId;
      expect(requestId).toBeDefined();
      await screen.unmount();
      await rs.waitFor(async () => {
        for (const event of await commands.takeFailedRequests()) failed(event);
        expect(failed).toHaveBeenCalledWith(expect.objectContaining({ requestId, canceled: true }));
      });
    } finally {
      await commands.stopTracingRequests();
    }
  });

  it("plays a paused compact audio chip from its renewed signed URL", async () => {
    const original =
      "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
    const renewed = `${original}#renewed`;
    const preview = (src: string) => (
      <AudioPreview compact name="clip.wav" src={src} revision="clip-v1" />
    );
    await using screen = await render(preview(original));
    const audio = screen.container.querySelector("audio")!;
    await act(() => audio.dispatchEvent(new Event("loadedmetadata")));
    await screen.rerender(preview(renewed));
    const play = rs.spyOn(audio, "play").mockResolvedValue();
    await screen.getByRole("button", { name: "Play clip.wav" }).click();
    expect(play).toHaveBeenCalledOnce();
    expect(audio.getAttribute("src")).toBe(renewed);
  });
});
