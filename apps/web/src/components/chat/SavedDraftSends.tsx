import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useShallow } from "zustand/react/shallow";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useSavedSends } from "./savedSends";

/**
 * Finds out what became of messages that were starting a thread. App-wide, because the draft each
 * comes back to need not be open.
 */
export function SavedDraftSends() {
  const draftIds = useComposerDraftStore(
    useShallow((state) =>
      Object.keys(state.savedSendsByThreadKey).filter((key) => state.draftThreadsByThreadKey[key]),
    ),
  );
  return draftIds.map((id) => <SavedDraftSend key={id} draftId={DraftId.make(id)} />);
}

function SavedDraftSend({ draftId }: { readonly draftId: DraftId }) {
  const environmentId = useComposerDraftStore(
    (state) => state.draftThreadsByThreadKey[draftId]?.environmentId ?? null,
  );
  return environmentId && <Watch draftId={draftId} environmentId={environmentId} />;
}

function Watch(props: { readonly draftId: DraftId; readonly environmentId: EnvironmentId }) {
  useSavedSends(props.draftId, props.environmentId);
  return null;
}
