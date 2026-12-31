import {
  createDraftThumbnails,
  type DraftThumbnailsKept,
  readHostThumbnail,
  thumbnailsFor,
} from "@t3tools/client-runtime/pluginRuntime/draftThumbnails";
import { useEffect, useState } from "react";

import { t3Platform } from "../../platform/native.ts";

/** The picker's thumbnail of one draft image, as a cache path read on the device only. */
export interface DraftThumbnailFile {
  readonly id: string;
  readonly thumbnailPath: string;
}

/** The picker's own JPEG thumbnail of a draft image, read size-checked from the app's cache. */
const readDraftThumbnail = (path: string) => readHostThumbnail(t3Platform(), path);

/**
 * Thumbnails of the current draft's images, for a plugin page that draws the composer. Only
 * while `enabled`, only for images the picker made a thumbnail of, and a result that finishes
 * after the user left the draft or removed the image is dropped. The path stays on the device.
 */
export function useDraftThumbnails(
  draftKey: string,
  images: ReadonlyArray<DraftThumbnailFile>,
  enabled: boolean,
  read: (path: string) => Promise<string | null> = readDraftThumbnail,
): ReadonlyMap<string, string> {
  // What the page is sent lives in state, so each kept thumbnail draws the composer again.
  const [kept, setKept] = useState<DraftThumbnailsKept | null>(null);
  const [thumbnails] = useState(() => createDraftThumbnails(read, setKept));
  const sources = images
    .filter(({ thumbnailPath }) => thumbnailPath !== "")
    .map(({ id, thumbnailPath }) => `${id}\u0000${thumbnailPath}`)
    .join("\u0001");
  useEffect(() => {
    thumbnails.show(
      draftKey,
      sources === ""
        ? []
        : sources.split("\u0001").map((entry) => {
            const [id, source] = entry.split("\u0000") as [string, string];
            return { id, source };
          }),
      enabled,
    );
  }, [thumbnails, draftKey, sources, enabled]);
  return thumbnailsFor(kept, draftKey);
}
