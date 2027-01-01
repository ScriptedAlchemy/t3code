import {
  createDocumentRewindCopyStore,
  createRewindCopies,
  type NativeRewindCopy,
} from "@t3tools/client-runtime/state/rewind-copies";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { t3Platform } from "../platform/native.ts";

/**
 * The copies in one file of the app's documents, which the OS never purges and the platform
 * replaces atomically. Its cache directory can be purged, so the files' contents go in the same
 * document rather than beside it.
 */
const DOCUMENT = "rewind-copies.json";

/** The rewind copies this app keeps, files included, until the user uses or discards them. */
export const rewindCopies = createRewindCopies(
  createDocumentRewindCopyStore<NativeRewindCopy>({
    read: () => t3Platform().readDocumentFile(DOCUMENT),
    write: (text) => t3Platform().writeDocumentFile(DOCUMENT, text),
  }),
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
