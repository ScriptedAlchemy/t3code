import { commands } from "@rstest/browser";
import { describe, expect, it, rs } from "@rstest/core";
import { StrictMode } from "react";

import { render } from "../../../test/render";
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
      });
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
});
