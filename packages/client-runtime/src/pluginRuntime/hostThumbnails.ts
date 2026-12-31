/** The longest thumbnail, as a data URL, a native host sends the page for one draft image. */
export const HOST_THUMBNAIL_MAX_CHARS = 48 * 1024;

/** The edge, in pixels, native hosts scale a draft image's thumbnail to. */
export const HOST_THUMBNAIL_EDGE = 160;

const THUMBNAIL_DATA_URL = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/**
 * A thumbnail the page may draw: only a bounded inline raster image. A path, a web address or
 * anything carrying a credential is never one, so the page can read nothing else of the device.
 */
export const isHostThumbnail = (value: string) =>
  value.length <= HOST_THUMBNAIL_MAX_CHARS && THUMBNAIL_DATA_URL.test(value);

/**
 * Whether a finished thumbnail still belongs to the draft the composer shows: the same draft and
 * an image still attached to it. Results for a draft the user left, or an image removed meanwhile,
 * are dropped.
 */
export const thumbnailStillCurrent = (input: {
  readonly draftKeyAtStart: string;
  readonly draftKeyNow: string;
  readonly attachmentId: string;
  readonly attachedNow: ReadonlyArray<string>;
}) => input.draftKeyAtStart === input.draftKeyNow && input.attachedNow.includes(input.attachmentId);

/** The most draft attachments a native host lists for the page. */
export const HOST_DRAFT_ATTACHMENTS_MAX = 32;

/** One draft attachment as a native composer holds it, before it is listed for the page. */
export interface NativeDraftAttachment {
  readonly type: "image" | "file";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly thumbnail: string | null;
}

/**
 * The draft's attachments as the page may see them: names and sizes clipped to what the page
 * accepts, and a thumbnail only when it is a bounded inline image. Nothing else of the device.
 */
export const hostDraftAttachments = (attachments: ReadonlyArray<NativeDraftAttachment>) =>
  attachments
    .filter(({ id }) => id.length > 0 && id.length <= 256)
    .slice(0, HOST_DRAFT_ATTACHMENTS_MAX)
    .map((attachment) => ({
      attachment: {
        type: attachment.type,
        id: attachment.id,
        name: attachment.name.slice(0, 255) || "attachment",
        mimeType: attachment.mimeType.slice(0, 100) || "application/octet-stream",
        sizeBytes: Number.isFinite(attachment.sizeBytes)
          ? Math.max(0, Math.floor(attachment.sizeBytes))
          : 0,
      },
      thumbnail:
        attachment.thumbnail !== null && isHostThumbnail(attachment.thumbnail)
          ? attachment.thumbnail
          : null,
    }));
