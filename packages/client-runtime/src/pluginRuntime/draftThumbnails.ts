import { isHostThumbnail, thumbnailStillCurrent } from "./hostThumbnails.ts";

/**
 * The most bytes of an image file a native host reads for a thumbnail: its base64 data URL then
 * stays within the page's thumbnail limit. A host checks a file's size before reading it.
 */
export const HOST_THUMBNAIL_MAX_BYTES = 35 * 1024;

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** The cache files a native host reads a thumbnail from; paths never leave the device. */
export interface ThumbnailFiles {
  readonly cacheFilesSize: (path: string) => Promise<number>;
  readonly readCacheFileBytes: (path: string) => Promise<ArrayBuffer>;
}

/**
 * The thumbnail at `path` as a data URL. Its size is checked before it is read, so a larger file
 * is never read; null when there is none or it is not a small JPEG.
 */
export async function readHostThumbnail(
  files: ThumbnailFiles,
  path: string,
): Promise<string | null> {
  const size = await files.cacheFilesSize(path);
  if (size <= 0 || size > HOST_THUMBNAIL_MAX_BYTES) return null;
  return jpegThumbnailOf(new Uint8Array(await files.readCacheFileBytes(path)));
}

/** A JPEG file's bytes as a thumbnail data URL, or null unless they are a bounded JPEG. */
export function jpegThumbnailOf(bytes: Uint8Array): string | null {
  if (bytes.byteLength > HOST_THUMBNAIL_MAX_BYTES || bytes[0] !== 0xff || bytes[1] !== 0xd8)
    return null;
  let out = "";
  for (let index = 0; index < bytes.byteLength; index += 3) {
    const a = bytes[index]!;
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    const word = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += BASE64[(word >> 18) & 63]! + BASE64[(word >> 12) & 63]!;
    out += b === undefined ? "=" : BASE64[(word >> 6) & 63]!;
    out += c === undefined ? "=" : BASE64[word & 63]!;
  }
  const dataUrl = `data:image/jpeg;base64,${out}`;
  return isHostThumbnail(dataUrl) ? dataUrl : null;
}

/** One image of the draft a native composer shows, by what its host renders a thumbnail from. */
export interface DraftImageSource {
  readonly id: string;
  /** Read on the device only; never sent to the page. */
  readonly source: string;
}

/** The thumbnails kept for one draft, by image id. */
export interface DraftThumbnailsKept {
  readonly draftKey: string;
  readonly byId: ReadonlyMap<string, string>;
}

/** The thumbnails `kept` holds for `draftKey`, or none while another draft's are held. */
export const thumbnailsFor = (kept: DraftThumbnailsKept | null, draftKey: string) =>
  kept?.draftKey === draftKey ? kept.byId : new Map<string, string>();

/**
 * The thumbnails a native host keeps for the draft it shows. `show` starts a render for each
 * image without one, only while enabled; a render that finishes after the user left the draft or
 * removed the image, or that is not a bounded inline image, is dropped.
 */
export function createDraftThumbnails(
  render: (source: string) => Promise<string | null>,
  /** Called with the draft's thumbnails each time one is kept. */
  onChange: (kept: DraftThumbnailsKept) => void,
) {
  let shown: DraftThumbnailsKept | null = null;
  let attached: ReadonlyArray<string> = [];
  const pending = new Set<string>();
  return {
    show(draftKey: string, images: ReadonlyArray<DraftImageSource>, enabled: boolean) {
      if (shown?.draftKey !== draftKey) shown = { draftKey, byId: new Map() };
      attached = images.map(({ id }) => id);
      if (!enabled) return;
      for (const { id, source } of images) {
        const key = JSON.stringify([draftKey, id]);
        if (shown.byId.has(id) || pending.has(key)) continue;
        pending.add(key);
        void render(source).then(
          (dataUrl) => {
            pending.delete(key);
            if (
              dataUrl === null ||
              !isHostThumbnail(dataUrl) ||
              shown === null ||
              !thumbnailStillCurrent({
                draftKeyAtStart: draftKey,
                draftKeyNow: shown.draftKey,
                attachmentId: id,
                attachedNow: attached,
              })
            )
              return;
            shown = { draftKey, byId: new Map(shown.byId).set(id, dataUrl) };
            onChange(shown);
          },
          () => void pending.delete(key),
        );
      }
    },
    /** The thumbnails kept for `draftKey`, or none while another draft's are held. */
    current: (draftKey: string) => thumbnailsFor(shown, draftKey),
  };
}
