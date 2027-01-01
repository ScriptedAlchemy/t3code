import { describe, expect, it } from "@rstest/core";
import * as Schema from "effect/Schema";

import {
  HOST_DRAFT_ATTACHMENTS_MAX,
  HOST_THUMBNAIL_MAX_CHARS,
  hostDraftAttachments,
  isHostThumbnail,
  thumbnailStillCurrent,
} from "./hostThumbnails.ts";
import { ComposerEditorState } from "./protocol.ts";

const decodeEditorState = Schema.decodeSync(ComposerEditorState);

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("host thumbnails of draft images", () => {
  it("lets through only a bounded inline raster image", () => {
    expect(isHostThumbnail(PIXEL)).toBe(true);
    expect(isHostThumbnail("data:image/jpeg;base64,/9j/4AAQ")).toBe(true);
    for (const offered of [
      "file:///var/mobile/Containers/Data/Application/x/Documents/shot.png",
      "/private/var/shot.png",
      "content://media/external/images/1",
      "https://example.com/shot.png?token=secret",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "data:text/html;base64,PGgxPg==",
      "data:image/png;base64,abc\nfile:///x",
      `data:image/png;base64,${"A".repeat(HOST_THUMBNAIL_MAX_CHARS)}`,
    ])
      expect(isHostThumbnail(offered), offered).toBe(false);
  });

  it("keeps a finished thumbnail only for an image still in the draft shown", () => {
    const at = { draftKeyAtStart: "a", attachmentId: "img" };
    expect(thumbnailStillCurrent({ ...at, draftKeyNow: "a", attachedNow: ["img"] })).toBe(true);
    expect(thumbnailStillCurrent({ ...at, draftKeyNow: "b", attachedNow: ["img"] })).toBe(false);
    expect(thumbnailStillCurrent({ ...at, draftKeyNow: "a", attachedNow: [] })).toBe(false);
  });

  it("lists attachments as the page accepts them, never with anything but a thumbnail", () => {
    const listed = hostDraftAttachments([
      {
        type: "image",
        id: "img",
        name: "x".repeat(400),
        mimeType: "",
        sizeBytes: -3.5,
        thumbnail: "file:///private/var/shot.png",
      },
      {
        type: "image",
        id: "",
        name: "nameless",
        mimeType: "image/png",
        sizeBytes: 1,
        thumbnail: null,
      },
      ...Array.from({ length: 40 }, (_, index) => ({
        type: "file" as const,
        id: `f${index}`,
        name: "notes.md",
        mimeType: "text/markdown",
        sizeBytes: 12,
        thumbnail: PIXEL,
      })),
    ]);
    expect(listed).toHaveLength(HOST_DRAFT_ATTACHMENTS_MAX);
    expect(listed[0]).toEqual({
      attachment: {
        type: "image",
        id: "img",
        name: "x".repeat(255),
        mimeType: "application/octet-stream",
        sizeBytes: 0,
      },
      thumbnail: null,
    });
    expect(listed[1]!.thumbnail).toBe(PIXEL);
    // What the hosts list always decodes as the page's editor state.
    expect(() =>
      decodeEditorState({
        selection: { start: 0, end: 0 },
        records: [],
        skills: [],
        attachments: listed,
        canInterrupt: false,
        contextActions: [],
      }),
    ).not.toThrow();
  });
});
