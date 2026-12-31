import { describe, expect, it } from "@rstest/core";

import {
  createDraftThumbnails,
  HOST_THUMBNAIL_MAX_BYTES,
  jpegThumbnailOf,
  readHostThumbnail,
} from "./draftThumbnails.ts";
import { HOST_THUMBNAIL_MAX_CHARS } from "./hostThumbnails.ts";

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** An app cache that records which files a host read. */
function cache(files: Record<string, Uint8Array>) {
  const reads: string[] = [];
  return {
    reads,
    cacheFilesSize: async (path: string) => files[path]?.byteLength ?? 0,
    readCacheFileBytes: async (path: string) => {
      reads.push(path);
      return files[path]!.slice().buffer;
    },
  };
}

describe("thumbnails a native host makes of draft images", () => {
  it("encodes a small JPEG the host read, and nothing else", () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a]);
    expect(jpegThumbnailOf(jpeg)).toBe(
      `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`,
    );
    const large = new Uint8Array(HOST_THUMBNAIL_MAX_BYTES).fill(0x41);
    large.set([0xff, 0xd8]);
    // The largest file a host reads still fits the page's limit.
    expect(jpegThumbnailOf(large)!.length).toBeLessThanOrEqual(HOST_THUMBNAIL_MAX_CHARS);
    const oversized = new Uint8Array(HOST_THUMBNAIL_MAX_BYTES + 1);
    oversized.set([0xff, 0xd8]);
    expect(jpegThumbnailOf(oversized)).toBeNull();
    // A PNG, or a file that is not an image at all, is not a picker thumbnail.
    expect(jpegThumbnailOf(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(jpegThumbnailOf(new TextEncoder().encode("file:///private/var/x"))).toBeNull();
  });

  it("keeps only renders that finish for an image still in the draft shown", async () => {
    const renders: Array<{ source: string; finish: (dataUrl: string | null) => void }> = [];
    let changes = 0;
    const thumbnails = createDraftThumbnails(
      (source) => new Promise((resolve) => renders.push({ source, finish: resolve })),
      () => void changes++,
    );
    // Lets each finished render reach the tracker; no clock is involved.
    const settle = async () => {
      for (let step = 0; step < 4; step++) await Promise.resolve();
    };
    const image = { id: "img", source: "file:///private/var/shot.png" };
    thumbnails.show("a", [image], false);
    expect(renders).toHaveLength(0);
    thumbnails.show("a", [image], true);
    thumbnails.show("a", [image], true);
    // One render per image, however often the composer shows it.
    expect(renders.map(({ source }) => source)).toEqual([image.source]);
    renders[0]!.finish(PIXEL);
    await settle();
    expect([...thumbnails.current("a")]).toEqual([["img", PIXEL]]);
    expect(changes).toBe(1);
    // Another draft holds an image of the same id; the first draft's thumbnail is not shown.
    thumbnails.show("b", [image], true);
    expect(thumbnails.current("b").size).toBe(0);
    expect(thumbnails.current("a").size).toBe(0);
    // That render finishes after the user went back; it belonged to draft b, so it is dropped.
    thumbnails.show("a", [image], true);
    renders[1]!.finish(PIXEL);
    await settle();
    expect(thumbnails.current("a").size).toBe(0);
    // Removed before its render finished, or not a bounded image: dropped as well.
    thumbnails.show("a", [], true);
    renders[2]!.finish(PIXEL);
    await settle();
    thumbnails.show("a", [image], true);
    renders[3]!.finish("file:///private/var/shot.png");
    await settle();
    expect(thumbnails.current("a").size).toBe(0);
    expect(changes).toBe(1);
  });

  it("reads the picker's small JPEG into a data URL, and never a larger file", async () => {
    const big = new Uint8Array(HOST_THUMBNAIL_MAX_BYTES + 1);
    big.set([0xff, 0xd8]);
    const files = cache({
      "composer-attachments/a-thumbnail.jpg": new Uint8Array([0xff, 0xd8, 0x01]),
      "composer-attachments/huge.jpg": big,
      "composer-attachments/b.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    });
    const thumbnail = await readHostThumbnail(files, "composer-attachments/a-thumbnail.jpg");
    expect(thumbnail).toBe("data:image/jpeg;base64,/9gB");
    expect(thumbnail).not.toContain("composer-attachments");
    expect(await readHostThumbnail(files, "composer-attachments/huge.jpg")).toBeNull();
    expect(await readHostThumbnail(files, "composer-attachments/missing.jpg")).toBeNull();
    expect(await readHostThumbnail(files, "composer-attachments/b.png")).toBeNull();
    // The oversized and missing files were never read.
    expect(files.reads).toEqual([
      "composer-attachments/a-thumbnail.jpg",
      "composer-attachments/b.png",
    ]);
  });
});
