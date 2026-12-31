import {
  createDocumentRewindCopyStore,
  createRewindCopies,
  type NativeRewindCopy,
  type RewindCopyDocument,
} from "@t3tools/client-runtime/state/rewind-copies";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

const FILE_NAME = "rewind-copies.json";

async function files() {
  const { File, Paths } = await import("expo-file-system");
  return {
    file: new File(Paths.document, FILE_NAME),
    backup: new File(Paths.document, `${FILE_NAME}.bak`),
    temp: new File(Paths.document, `${FILE_NAME}.tmp`),
  };
}

function isComplete(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The copies in the app's documents, which the OS never purges. A write goes to a temporary file
 * first, and the last complete file stays as a backup until the new one is in place, since Expo
 * can remove or partially copy the destination before a move fails.
 */
const document: RewindCopyDocument = {
  async read() {
    const { file, backup } = await files();
    if (file.exists) {
      const text = await file.text();
      // An unreadable file with no backup is returned as it is, so that nothing overwrites it.
      if (isComplete(text) || !backup.exists) return text;
    }
    return backup.exists ? await backup.text() : undefined;
  },
  async write(text) {
    const { file, backup, temp } = await files();
    temp.create({ intermediates: true, overwrite: true });
    await temp.write(text);
    // Only a complete file becomes the backup, never one a failed move left half written.
    if (file.exists && isComplete(await file.text())) file.copySync(backup, { overwrite: true });
    temp.moveSync(file, { overwrite: true });
    try {
      if (backup.exists) backup.delete();
    } catch {
      // The installed file is authoritative even if backup cleanup fails.
    }
  },
};

/** The rewind copies this app keeps, files included, until the user uses or discards them. */
export const rewindCopies = createRewindCopies(
  createDocumentRewindCopyStore<NativeRewindCopy>(document),
);

/** A copy that could not be removed stays as a card on its thread. */
export const eraseThreadRewindCopies = (threadRef: ScopedThreadRef): void =>
  void rewindCopies
    .erase(
      (copy) =>
        copy.environmentId === threadRef.environmentId && copy.threadId === threadRef.threadId,
    )
    .catch(() => undefined);

export const eraseEnvironmentRewindCopies = (environmentId: string): Promise<void> =>
  rewindCopies.erase((copy) => copy.environmentId === environmentId);
