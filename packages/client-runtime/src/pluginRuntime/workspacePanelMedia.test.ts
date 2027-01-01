import { describe, expect, it } from "@rstest/core";

import {
  createWorkspacePanelMedia,
  createWorkspacePanelMediaHolder,
  WORKSPACE_FRAME_TTL_MS,
  WORKSPACE_FRAMES_PER_RESOURCE,
  WORKSPACE_IMAGE_MAX_BYTES,
  WORKSPACE_TRANSFER_IDLE_MS,
} from "./workspacePanelMedia.ts";
import { WORKSPACE_IMAGE_PART_BYTES } from "./workspacePanelProtocol.ts";

const preview = { kind: "preview" as const, environmentId: "env", threadId: "t", tabId: "a" };
const frame = (bytes = new Uint8Array([1, 2, 3])) => ({
  resource: preview,
  mimeType: "image/png" as const,
  bytes,
  capturedAt: "now",
});
const header = (totalBytes: number) => ({
  observationId: "obs",
  label: "Preview",
  resource: preview,
  mimeType: "image/png" as const,
  totalBytes,
  capturedAt: "now",
});

describe("workspace panel media", () => {
  it("holds the latest frames per resource until they expire", () => {
    let time = 0;
    const media = createWorkspacePanelMedia({ now: () => time });
    const ids = Array.from({ length: WORKSPACE_FRAMES_PER_RESOURCE + 1 }, () =>
      media.frames.put(frame())!,
    );
    // The oldest frame past the per-resource limit is gone; the newest still resolve.
    expect(media.frames.take(ids[0]!, preview)).toBeNull();
    expect(media.frames.take(ids[1]!, preview)?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    const late = media.frames.put(frame())!;
    time += WORKSPACE_FRAME_TTL_MS + 1;
    expect(media.frames.take(late, preview)).toBeNull();
    expect(media.frames.put(frame(new Uint8Array()))).toBeNull();
    expect(media.frames.put(frame(new Uint8Array(WORKSPACE_IMAGE_MAX_BYTES + 1)))).toBeNull();
  });

  it("resolves a reference to its own frame after a later one arrives for the same resource", () => {
    const media = createWorkspacePanelMedia();
    const a = media.frames.put(frame(new Uint8Array([1])))!;
    const b = media.frames.put(frame(new Uint8Array([2])))!;
    expect(media.frames.take(a, preview)?.bytes).toEqual(new Uint8Array([1]));
    expect(media.frames.take(b, preview)?.bytes).toEqual(new Uint8Array([2]));
  });

  it("assembles parts in order and refuses gaps, oversize parts, extra transfers and stalls", () => {
    let time = 0;
    const media = createWorkspacePanelMedia({ now: () => time });
    const total = WORKSPACE_IMAGE_PART_BYTES + 5;
    expect(
      media.part({
        transferId: "a",
        offset: 0,
        bytes: new Uint8Array(WORKSPACE_IMAGE_PART_BYTES).fill(1),
        header: header(total),
      }),
    ).toEqual({ status: "more" });
    const done = media.part({
      transferId: "a",
      offset: WORKSPACE_IMAGE_PART_BYTES,
      bytes: new Uint8Array(5).fill(2),
    });
    expect(done.status).toBe("done");
    if (done.status === "done") {
      expect(done.bytes.length).toBe(total);
      expect(done.bytes.at(-1)).toBe(2);
      expect(done.transfer.observationId).toBe("obs");
    }
    // A part out of order ends the transfer; a part without a known transfer is stale.
    media.part({ transferId: "b", offset: 0, bytes: new Uint8Array(4), header: header(8) });
    expect(media.part({ transferId: "b", offset: 6, bytes: new Uint8Array(2) })).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    expect(media.part({ transferId: "b", offset: 4, bytes: new Uint8Array(4) })).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    expect(
      media.part({
        transferId: "c",
        offset: 0,
        bytes: new Uint8Array(WORKSPACE_IMAGE_PART_BYTES + 1),
        header: header(WORKSPACE_IMAGE_PART_BYTES + 1),
      }),
    ).toEqual({ status: "refused", reason: "unavailable" });
    expect(
      media.part({
        transferId: "d",
        offset: 0,
        bytes: new Uint8Array(1),
        header: header(WORKSPACE_IMAGE_MAX_BYTES + 1),
      }),
    ).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    // Two transfers at once; a third waits until one ends or stalls.
    media.part({ transferId: "e", offset: 0, bytes: new Uint8Array(1), header: header(2) });
    media.part({ transferId: "f", offset: 0, bytes: new Uint8Array(1), header: header(2) });
    expect(
      media.part({ transferId: "g", offset: 0, bytes: new Uint8Array(1), header: header(2) }),
    ).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    time += WORKSPACE_TRANSFER_IDLE_MS + 1;
    expect(media.part({ transferId: "e", offset: 1, bytes: new Uint8Array(1) })).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    expect(
      media.part({ transferId: "g", offset: 0, bytes: new Uint8Array(1), header: header(2) }),
    ).toEqual({
      status: "more",
    });
  });

  it("drops every frame and transfer when its mount is disposed", () => {
    const media = createWorkspacePanelMedia();
    const id = media.frames.put(frame())!;
    media.part({ transferId: "a", offset: 0, bytes: new Uint8Array(1), header: header(2) });
    media.dispose();
    expect(media.frames.take(id, preview)).toBeNull();
    expect(media.frames.put(frame())).toBeNull();
    expect(media.part({ transferId: "a", offset: 1, bytes: new Uint8Array(1) })).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
  });

  it("keeps a mount's media across renders and disposes it when the mount changes or leaves", () => {
    const holder = createWorkspacePanelMediaHolder();
    const first = holder.for("panel-a");
    expect(holder.for("panel-a")).toBe(first);
    const id = first.frames.put(frame())!;
    // Another panel, release or grant is another identity: the old mount's references go stale.
    const second = holder.for("panel-b");
    expect(second).not.toBe(first);
    expect(first.frames.take(id, preview)).toBeNull();
    expect(first.frames.put(frame())).toBeNull();
    const kept = second.frames.put(frame())!;
    holder.dispose();
    expect(second.frames.take(kept, preview)).toBeNull();
    // A screen that mounts again starts fresh.
    expect(holder.for("panel-b").frames.put(frame())).not.toBeNull();
  });
});
