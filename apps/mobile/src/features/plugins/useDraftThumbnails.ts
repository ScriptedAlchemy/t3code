import {
  createDraftThumbnails,
  type DraftThumbnailsKept,
  thumbnailsFor,
} from "@t3tools/client-runtime/pluginRuntime/draftThumbnails";
import { HOST_THUMBNAIL_EDGE } from "@t3tools/client-runtime/pluginRuntime/hostThumbnails";
import { useEffect, useState } from "react";

/** One image of the draft the composer shows, as the device holds it. */
export interface DraftImage {
  readonly id: string;
  readonly previewUri: string;
}

/** Scales one device image to a bounded JPEG data URL, or null when it cannot. */
export async function renderDraftThumbnail(uri: string): Promise<string | null> {
  const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
  const edit = ImageManipulator.manipulate(uri);
  try {
    edit.resize({ width: HOST_THUMBNAIL_EDGE });
    const rendered = await edit.renderAsync();
    try {
      const saved = await rendered.saveAsync({
        format: SaveFormat.JPEG,
        compress: 0.6,
        base64: true,
      });
      return saved.base64 ? `data:image/jpeg;base64,${saved.base64}` : null;
    } finally {
      rendered.release();
    }
  } finally {
    edit.release();
  }
}

/**
 * Thumbnails of the current draft's images, for a plugin page that draws the composer. Only
 * while `enabled`, only for this draft's images, and a result that finishes after the user left
 * the draft or removed the image is dropped. A thumbnail never carries the image's path.
 */
export function useDraftThumbnails(
  draftKey: string,
  images: ReadonlyArray<DraftImage>,
  enabled: boolean,
  render: (uri: string) => Promise<string | null> = renderDraftThumbnail,
): ReadonlyMap<string, string> {
  // What the page is sent lives in state, so each kept thumbnail draws the composer again.
  const [kept, setKept] = useState<DraftThumbnailsKept | null>(null);
  const [thumbnails] = useState(() => createDraftThumbnails(render, setKept));
  const sources = images.map(({ id, previewUri }) => `${id}\u0000${previewUri}`).join("\u0001");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- renders thumbnails of the draft's images on the device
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
