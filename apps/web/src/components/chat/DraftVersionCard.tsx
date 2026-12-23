import { useGT } from "gt-react";

import {
  type ComposerThreadTarget,
  draftSync,
  resolveComposerDraftKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { type SavedDraftVersion, useDraftVersionStore } from "../../composerDraftSync";
import { KeptMessageCard } from "./RewindCopyCard";

const readableText = ({ content }: SavedDraftVersion) =>
  [
    content.prompt,
    ...(content.reviewComments ?? []).map(({ text }) => text),
    ...(content.previewAnnotations ?? []).map(({ comment }) => comment),
  ].join("\n\n");

/** What this browser has of a draft beside the text in the composer, and why nothing was sent. */
export function DraftVersionNotices(props: {
  readonly target: ComposerThreadTarget;
  /** Puts the cursor behind a prompt that another version brought. */
  readonly onShown: (prompt: string) => void;
}) {
  const { target, onShown } = props;
  const gt = useGT();
  const key = useComposerDraftStore((state) => resolveComposerDraftKey(state, target)) ?? "";
  const draft = useComposerDraftStore((state) => state.draftsByThreadKey[key]);
  const version = useDraftVersionStore((state) => state.offered[key]);
  const isUnsaved = useDraftVersionStore((state) => state.unsaved.has(key));
  const isRefreshed = useDraftVersionStore(
    ({ refreshed }) => refreshed?.key === key && refreshed.prompt === (draft?.prompt ?? ""),
  );
  const onUse = async (id: string) => {
    const reason = draftSync.showOther(key, id);
    if (reason === "attachments")
      return gt`Wait for attachments to finish preparing, then try again.`;
    if (reason === "unsaved") return gt`Your text here is not saved yet, so it stays.`;
    onShown(useComposerDraftStore.getState().draftsByThreadKey[key]?.prompt ?? "");
    return null;
  };
  return (
    <>
      {version ? (
        <div className="mb-2">
          <KeptMessageCard
            key={version.startedAt}
            title={gt`Another version of this draft`}
            note={gt`From another tab, or from a message that was not sent. Using it keeps the text you have here.`}
            message={{
              createdBy: "user",
              text: readableText(version),
              attachments: [...version.content.attachments, ...(version.content.files ?? [])].map(
                (attachment) => ({ ...attachment, source: undefined, type: "file" }),
              ),
            }}
            useLabel={gt`Use this version`}
            onUse={() => onUse(version.id)}
            onDiscard={async () => {
              draftSync.discard(key, version.id);
              return null;
            }}
            question={gt`It is not saved anywhere else.`}
          />
        </div>
      ) : null}
      <div role="status" className="text-xs text-muted-foreground *:mb-2">
        {isRefreshed ? (
          <p>{gt`Nothing was sent. This draft was sent or changed in another tab.`}</p>
        ) : null}
        {isUnsaved ? (
          <p className="text-destructive-foreground">
            {gt`This draft is not saved, because browser storage is full or blocked. Keep this page open.`}
          </p>
        ) : null}
      </div>
    </>
  );
}
