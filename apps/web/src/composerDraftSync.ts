import { createDraftVersionSync } from "@t3tools/client-runtime/state/draft-version-sync";
import type { DraftVersion } from "@t3tools/plugin-api/ui";
import { create } from "zustand";

import { isComposerInUse } from "./components/chat/composerInUse";
import { draftHistory } from "./composerDraftHistory";
import { isSentMessage } from "./composerDraftVersions";
import type {
  PersistedComposerThreadDraftState,
  PersistedDraftThreadState,
} from "./composerDraftStore";

type Content = PersistedComposerThreadDraftState;
export type SavedDraftVersion = DraftVersion<Content, PersistedDraftThreadState>;

const SHOWN_VERSIONS_KEY = "t3code:composer-drafts-shown";

/** What this browser saved for a draft beside what the composer shows. */
export const useDraftVersionStore = create<{
  /** The newest version this page does not show, by draft. */
  readonly offered: Readonly<Record<string, SavedDraftVersion>>;
  /** Drafts the browser has no room for, or does not let this page save. */
  readonly unsaved: ReadonlySet<string>;
  /** The draft that a Send updated instead of sending, and the prompt it has since. */
  readonly refreshed: { readonly key: string; readonly prompt: string } | null;
}>(() => ({ offered: {}, unsaved: new Set(), refreshed: null }));

type DraftSyncHost = Omit<
  Parameters<typeof createDraftVersionSync<Content, PersistedDraftThreadState>>[0],
  "history" | "isSentMessage" | "shownVersions" | "isComposerInUse" | "now" | "defer" | "publish"
>;

/** Keeps the drafts of this page and the versions in the browser's storage in step. */
export function createDraftSync(host: DraftSyncHost) {
  return createDraftVersionSync<Content, PersistedDraftThreadState>({
    ...host,
    history: draftHistory,
    isSentMessage,
    // A tab's own shown versions, which a reload keeps and a duplicated tab copies.
    shownVersions: {
      read: () =>
        JSON.parse(sessionStorage.getItem(SHOWN_VERSIONS_KEY) ?? "{}") as Readonly<
          Record<string, string | number>
        >,
      write: (shown) => sessionStorage.setItem(SHOWN_VERSIONS_KEY, JSON.stringify(shown)),
    },
    isComposerInUse,
    now: () => Date.now(),
    defer: (run) => {
      const timer = setTimeout(run, 500);
      return () => clearTimeout(timer);
    },
    publish: ({ offered, unsaved }) => useDraftVersionStore.setState({ offered, unsaved }),
  });
}
