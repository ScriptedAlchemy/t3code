import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import { useState } from "react";

import {
  webServiceConsumerIdentity,
  webThreadLabelService,
  runtimeIdentity,
} from "./webServiceMetadata.ts";

function ReadWebServiceLabel() {
  const client = useFeatureClient();
  const { snapshot } = useComposerController();
  const [feedback, setFeedback] = useState<{
    readonly threadId: string;
    readonly message: string;
  } | null>(null);
  const message = feedback?.threadId === snapshot.threadId ? feedback.message : null;

  const read = async () => {
    const response = await client.service?.(
      webServiceConsumerIdentity.pluginId,
      "label",
      webThreadLabelService,
      "from consumer",
    );
    setFeedback({
      threadId: snapshot.threadId ?? "",
      message: response?.ok
        ? `${response.value.label} (${response.value.threadId})`
        : "The web service could not be reached.",
    });
  };

  return (
    <div data-testid="federated-web-service-item">
      <ComposerParts.ActionButton
        data-testid="federated-web-service"
        disabled={snapshot.projectId === null || snapshot.threadId === null}
        onClick={() => void read()}
      >
        Read web service
      </ComposerParts.ActionButton>
      {message !== null && (
        <span role="status" data-testid="federated-web-service-status">
          {message}
        </span>
      )}
    </div>
  );
}

export const uiPlugin: UiPlugin = {
  ...webServiceConsumerIdentity,
  target: "web",
  activate() {
    runtimeIdentity.events.push("consumer:activate");
  },
  contributions: [{ localId: "label", kind: "toolbar", Component: ReadWebServiceLabel }],
};

export { runtimeIdentity };
