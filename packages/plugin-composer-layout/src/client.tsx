import {
  ComposerParts,
  useComposerController,
  type ComposerSurfaceProps,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { useState } from "react";

import { composerLayoutIdentity } from "./identity.ts";
import styles from "./composer.module.css";

function ComposerFrame({ Original }: ComposerSurfaceProps) {
  const { snapshot } = useComposerController();
  if (snapshot.text.includes("[fixture-crash]")) {
    throw new Error("Composer layout fixture requested a rendering failure.");
  }
  return (
    <div
      className={styles.frame}
      data-testid="federated-composer-layout"
      data-draft-key={snapshot.draftKey}
    >
      <span className={styles.summary} data-testid="federated-composer-summary">
        {snapshot.text.length} characters · {snapshot.attachmentCount} attachments
      </span>
      <Original />
    </div>
  );
}

function CompactComposer({ parts }: ComposerSurfaceProps) {
  return (
    <div className={styles.compact} data-testid="federated-composer-compact">
      <parts.Toolbar />
      <parts.Controls />
    </div>
  );
}

function CompleteComposer({ parts }: ComposerSurfaceProps) {
  const { snapshot } = useComposerController();
  if (snapshot.text.includes("[fixture-layout-crash]")) {
    throw new Error("Composer layout fixture requested a rendering failure.");
  }
  return (
    <div
      className={styles.layout}
      data-testid="federated-complete-composer"
      data-draft-key={snapshot.draftKey}
    >
      <div className={styles.layoutHeader}>
        <parts.ModelControls />
        <span className={styles.summary}>{snapshot.text.length} characters</span>
      </div>
      <parts.ContextItems />
      <parts.Attachments />
      <parts.Editor />
      <div className={styles.layoutActions}>
        <parts.Toolbar />
        {snapshot.text.includes("[fixture-layout-omit]") ? null : <parts.SubmitControls />}
        {snapshot.text.includes("[fixture-layout-duplicate]") ? <parts.SubmitControls /> : null}
      </div>
      <parts.Footer />
    </div>
  );
}

function PlainEditor() {
  const { snapshot, actions } = useComposerController();
  return (
    <textarea
      aria-label="Message"
      className={styles.editor}
      data-testid="federated-plain-editor"
      value={snapshot.text}
      disabled={!snapshot.canEdit}
      onChange={(event) => actions.replaceText(event.currentTarget.value)}
    />
  );
}

export const uiPlugin = {
  ...composerLayoutIdentity,
  target: "web",
  contributions: [
    { localId: "complete", kind: "composer.layout", Component: CompleteComposer },
    { localId: "plain-editor", kind: "composer.editor", Component: PlainEditor },
    { localId: "frame", kind: "decorator", Component: ComposerFrame },
    { localId: "compact", kind: "replacement", Component: CompactComposer },
  ],
} satisfies UiPlugin;

export const runtimeIdentity = { useState, useComposerController, ComposerParts };
