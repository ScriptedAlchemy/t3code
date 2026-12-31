// This file imports nothing, so a TLA-ts model can check these rules.

interface StoredVersion {
  readonly id: string;
  readonly draftKey: string;
  readonly content: unknown;
}

/**
 * The attachments of versions no composer shows. A native client keeps their files, as web keeps
 * an upload that another version still uses, so showing that version later finds them.
 */
export function hiddenVersionAttachments<Attachment>(
  versions: ReadonlyArray<StoredVersion>,
  shown: Readonly<Record<string, unknown>>,
): ReadonlyArray<Attachment> {
  return versions.flatMap((version) => {
    if (version.id === shown[version.draftKey]) return [];
    const attachments = (version.content as { readonly attachments?: unknown } | null)?.attachments;
    return Array.isArray(attachments) ? (attachments as ReadonlyArray<Attachment>) : [];
  });
}

/**
 * The attachments whose files a client may delete: those no hidden version names. A new chat a
 * user discards keeps the files its other versions still show.
 */
export function releasableAttachments<Attachment>(
  attachments: ReadonlyArray<Attachment>,
  hidden: ReadonlyArray<Attachment>,
  sameFile: (a: Attachment, b: Attachment) => boolean,
): ReadonlyArray<Attachment> {
  return attachments.filter((attachment) => !hidden.some((kept) => sameFile(kept, attachment)));
}
