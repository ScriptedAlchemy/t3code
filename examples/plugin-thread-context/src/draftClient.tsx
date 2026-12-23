import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";

import { draftButton, draftIdentity, draftText } from "./draftMetadata.ts";

function InsertText() {
  const { snapshot, actions } = useComposerController();
  return (
    <ComposerParts.ActionButton
      disabled={!snapshot.canEdit}
      onClick={() => actions.appendText(draftText)}
    >
      {draftButton}
    </ComposerParts.ActionButton>
  );
}

export const uiPlugin = {
  ...draftIdentity,
  target: "web",
  contributions: [{ localId: "insert", kind: "toolbar", Component: InsertText }],
} satisfies UiPlugin;
