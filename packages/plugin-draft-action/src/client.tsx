import {
  ComposerParts,
  useComposerController,
  useUiCommand,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { useState } from "react";

import { draftActionIdentity } from "./identity.ts";

function InsertDraftAction() {
  const insert = useUiCommand("t3/draft-action/insert-command");
  return (
    <ComposerParts.ActionButton
      disabled={!insert.available || insert.running}
      onClick={() => {
        void insert.execute();
      }}
    >
      Insert fixture draft
    </ComposerParts.ActionButton>
  );
}

export const uiPlugin = {
  ...draftActionIdentity,
  target: "web",
  contributions: [
    { localId: "insert", kind: "toolbar", Component: InsertDraftAction },
    {
      localId: "insert-command",
      kind: "command",
      execute: ({ actions }) => {
        actions?.appendText("Federated draft action");
      },
    },
    {
      localId: "validate",
      kind: "composer.intent.validate",
      validate: ({ snapshot, submissionTarget }) =>
        submissionTarget === "provider-turn" && snapshot.text.includes("[fixture-block]")
          ? {
              decision: "reject",
              message: "Remove [fixture-block] before sending this fixture draft.",
            }
          : { decision: "allow" },
    },
  ],
} satisfies UiPlugin;

export const runtimeIdentity = { useState, useComposerController, ComposerParts };
