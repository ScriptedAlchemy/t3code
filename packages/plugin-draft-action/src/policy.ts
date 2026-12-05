import type { UiPlugin } from "@t3tools/plugin-api/ui";

export const uiPlugin = {
  pluginId: "t3/draft-intent-policy",
  releaseId: "v1",
  hostApiVersion: "1",
  target: "web",
  contributions: [
    {
      localId: "prepare",
      kind: "composer.intent.prepare",
      prepare: ({ snapshot }) => {
        if (snapshot.text.startsWith("[fixture-prepare] "))
          return { text: `Prepared: ${snapshot.text.slice("[fixture-prepare] ".length)}` };
        if (
          snapshot.text === "[fixture-prepare-block]" ||
          snapshot.text.includes("[fixture-annotation-prepare-block]") ||
          (snapshot.text.includes("[fixture-one-attachment-block]") &&
            snapshot.attachmentCount >= 1) ||
          (snapshot.text.includes("[fixture-two-attachments-block]") &&
            snapshot.attachmentCount >= 2)
        )
          return { text: "[fixture-block]" };
        return {};
      },
    },
  ],
} satisfies UiPlugin;
