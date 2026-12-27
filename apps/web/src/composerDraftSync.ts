import { EnvironmentId, type MessageId } from "@t3tools/contracts/baseSchemas";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { createDraftSync as createSync } from "@t3tools/plugin-saved-drafts";
import * as Hash from "effect/Hash";
import { create } from "zustand";

import { isComposerInUse } from "./components/chat/composerInUse";
import type { DraftVersion } from "@t3tools/plugin-saved-drafts/rules";
import { draftHistory, isSentMessage } from "./composerDraftVersions";
import type {
  PersistedComposerThreadDraftState,
  PersistedDraftThreadState,
} from "./composerDraftStore";

export type SavedDraftVersion = DraftVersion<
  PersistedComposerThreadDraftState,
  PersistedDraftThreadState
>;

/** What this browser saved for a draft beside what the composer shows. */
export const useDraftVersionStore = create<{
  /** The newest version this page does not show, by draft. */
  readonly offered: Readonly<Record<string, SavedDraftVersion>>;
  /** Drafts the browser has no room for, or does not let this page save. */
  readonly unsaved: ReadonlySet<string>;
  /** The draft that a Send updated instead of sending, and the prompt it has since. */
  readonly refreshed: { readonly key: string; readonly prompt: string } | null;
}>(() => ({ offered: {}, unsaved: new Set(), refreshed: null }));

const createHistory = createSync<
  MessageId,
  RuntimeMode,
  EnvironmentId,
  PersistedComposerThreadDraftState,
  PersistedDraftThreadState
>;
const adapters = {
  history: draftHistory,
  isSentMessage,
  isRuntimeModeAbove,
  isComposerInUse,
  environmentId: (id: string) => EnvironmentId.make(id),
  hash: Hash.string,
  update: useDraftVersionStore.setState,
  isUnsaved: (key: string) => useDraftVersionStore.getState().unsaved.has(key),
};
export const createDraftSync = (
  host: Omit<Parameters<typeof createHistory>[0], keyof typeof adapters>,
) => createHistory({ ...host, ...adapters });
