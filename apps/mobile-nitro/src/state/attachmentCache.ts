import { releasableAttachments } from "@t3tools/client-runtime/state/draft-version-rules";
import { PastedTextAttachmentSource } from "@t3tools/contracts/chatAttachment";
import type { PickedAttachment } from "app-t3uikit";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";

export const SavedDraftAttachment = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["image", "video", "file"]),
  path: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  thumbnailPath: Schema.String,
  source: Schema.optionalKey(PastedTextAttachmentSource),
});

/** The files hidden draft versions still name; a version shown later finds them. */
let keptByVersions: () => ReadonlyArray<Pick<PickedAttachment, "path">> = () => [];
export function keepAttachmentFilesOfVersions(
  read: () => ReadonlyArray<Pick<PickedAttachment, "path">>,
): void {
  keptByVersions = read;
}

/** Deletes the attachments' cached copies, except those a hidden draft version still names. */
export function discardAttachmentFiles(attachments: ReadonlyArray<PickedAttachment>): void {
  const kept = keptByVersions();
  for (const attachment of releasableAttachments<Pick<PickedAttachment, "path">>(
    attachments,
    kept,
    (a, b) => a.path === b.path,
  ) as ReadonlyArray<PickedAttachment>) {
    void t3Platform()
      .removeCacheFiles(attachment.path)
      .catch(() => undefined);
    if (attachment.thumbnailPath !== "") {
      void t3Platform()
        .removeCacheFiles(attachment.thumbnailPath)
        .catch(() => undefined);
    }
  }
}
