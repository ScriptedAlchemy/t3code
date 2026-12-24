import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import {
  ComposerParts,
  useComposerController,
  type ComposerController,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { useEffect, useRef, useState } from "react";

import { scoringIdentity, scoringRead } from "./scoringMetadata.ts";
import styles from "./thread-context.module.css";

function ReadResultScore() {
  const client = useFeatureClient();
  const { controller, snapshot } = useComposerController();
  const pending = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const [busyOwner, setBusyOwner] = useState<ComposerController | null>(null);
  const [feedback, setFeedback] = useState<{
    readonly owner: ComposerController;
    readonly message: string;
  } | null>(null);
  const scope =
    snapshot.projectId === null || snapshot.threadId === null
      ? null
      : {
          environmentId: snapshot.environmentId,
          projectId: snapshot.projectId,
          threadId: snapshot.threadId,
        };
  const availability =
    scope === null ? null : client.availability(scoringIdentity, scoringRead, scope);
  const message =
    availability?.available === false
      ? availability.code === "incompatible"
        ? "Result scores need a matching plugin release on this environment."
        : "Result scores are unavailable for this environment."
      : feedback?.owner === controller
        ? feedback.message
        : null;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.current?.abort();
      pending.current = null;
    };
  }, []);

  const readScore = async () => {
    const captured = controller.getSnapshot();
    if (pending.current !== null || captured.projectId === null || captured.threadId === null)
      return;
    const abort = new AbortController();
    pending.current = abort;
    setBusyOwner(controller);
    setFeedback(null);
    const ownsResult = () => {
      const current = controller.getSnapshot();
      return (
        current.environmentId === captured.environmentId &&
        current.projectId === captured.projectId &&
        current.threadId === captured.threadId
      );
    };
    const unsubscribe = controller.subscribe(() => {
      if (!ownsResult()) abort.abort();
    });
    try {
      const response = await client.invoke(
        scoringIdentity,
        scoringRead,
        {},
        {
          scope: {
            environmentId: captured.environmentId,
            projectId: captured.projectId,
            threadId: captured.threadId,
          },
          signal: abort.signal,
        },
      );
      if (abort.signal.aborted || !mounted.current || !ownsResult()) return;
      const result = response.ok ? response.value.result : undefined;
      setFeedback({
        owner: controller,
        message:
          result === undefined
            ? "The result score could not be read."
            : result === null
              ? "No result score yet. Check Plugin model use in Settings."
              : `Score ${result.score}/100${result.evidenceTruncated ? " (partial result)" : ""}: ${result.summary}`,
      });
    } catch {
      if (!abort.signal.aborted && mounted.current && ownsResult()) {
        setFeedback({ owner: controller, message: "The result score could not be read." });
      }
    } finally {
      unsubscribe();
      if (pending.current === abort) {
        pending.current = null;
        if (mounted.current) setBusyOwner(null);
      }
    }
  };

  return (
    <div className={styles.action} data-testid="federated-scoring-item">
      <ComposerParts.ActionButton
        data-testid="federated-scoring"
        disabled={busyOwner === controller || availability?.available !== true}
        onClick={() => void readScore()}
      >
        {busyOwner === controller ? "Reading score…" : "Read result score"}
      </ComposerParts.ActionButton>
      {message !== null && (
        <span className={styles.status} role="status" data-testid="federated-scoring-status">
          {message}
        </span>
      )}
    </div>
  );
}

export const uiPlugin: UiPlugin = {
  ...scoringIdentity,
  target: "web",
  contributions: [{ localId: "score", kind: "toolbar", Component: ReadResultScore }],
};

export const runtimeIdentity = { useState, useComposerController, ComposerParts, useFeatureClient };
