import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import {
  ComposerParts,
  useComposerController,
  type ComposerController,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { useEffect, useRef, useState } from "react";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  transactionCommand,
  transactionDomain,
  transactionIdentity,
} from "./transactionMetadata.ts";
import styles from "./thread-context.module.css";

// Navigation must retain an uncertain command's identity until its receipt is recovered.
const outstanding = new Map<string, string>();

function PublishNotice() {
  const client = useFeatureClient();
  const { controller, snapshot } = useComposerController();
  const mounted = useRef(false);
  const pending = useRef<AbortController | null>(null);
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
  const key =
    scope === null ? null : JSON.stringify([scope.environmentId, scope.projectId, scope.threadId]);
  const recovering = key !== null && outstanding.has(key);
  const availability =
    scope === null
      ? null
      : client.commandAvailability(
          transactionIdentity,
          transactionDomain.localId,
          transactionCommand,
          scope,
        );
  const busy = busyOwner === controller;
  const unavailable = availability?.available !== true && !recovering;
  const message =
    feedback?.owner === controller
      ? feedback.message
      : recovering
        ? "The previous notice may have been saved. Confirm its result before publishing another."
        : unavailable
          ? "Publishing is unavailable for this environment."
          : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancels pending transport and prevents a disposed contribution from accepting its result.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.current?.abort();
      pending.current = null;
    };
  }, []);

  const publish = async () => {
    const captured = controller.getSnapshot();
    if (
      pending.current !== null ||
      !captured.canEdit ||
      captured.projectId === null ||
      captured.threadId === null
    )
      return;
    const capturedScope = {
      environmentId: captured.environmentId,
      projectId: captured.projectId,
      threadId: captured.threadId,
    };
    const ownerKey = JSON.stringify([
      capturedScope.environmentId,
      capturedScope.projectId,
      capturedScope.threadId,
    ]);
    const previousId = outstanding.get(ownerKey);
    if (previousId === undefined && outstanding.size >= 128) {
      setFeedback({
        owner: controller,
        message: "Confirm pending notices before publishing another.",
      });
      return;
    }
    const commandId = previousId ?? SecureRandom.uuidV4Unsafe();
    outstanding.set(ownerKey, commandId);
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
      const result = await client.command(
        transactionIdentity,
        transactionDomain.localId,
        transactionCommand,
        {},
        {
          scope: capturedScope,
          commandId,
          signal: abort.signal,
        },
      );
      if (result.ok || !result.uncertain) outstanding.delete(ownerKey);
      if (abort.signal.aborted || !mounted.current || !ownsResult()) return;
      setFeedback({
        owner: controller,
        message: result.ok
          ? result.replayed
            ? "The previous notice was already published."
            : `Notice ${result.value.count} published.`
          : result.uncertain
            ? "The notice may have been saved. Confirm the result to avoid publishing twice."
            : result.code === "forbidden"
              ? "This session cannot publish notices."
              : "The notice could not be published.",
      });
    } catch {
      if (mounted.current && ownsResult())
        setFeedback({
          owner: controller,
          message: "The notice may have been saved. Confirm the result to avoid publishing twice.",
        });
    } finally {
      unsubscribe();
      if (pending.current === abort) {
        pending.current = null;
        if (mounted.current) setBusyOwner(null);
      }
    }
  };

  return (
    <div className={styles.action} data-testid="federated-transaction-item">
      <ComposerParts.ActionButton
        data-testid="federated-transaction"
        disabled={
          busy ||
          !snapshot.canEdit ||
          scope === null ||
          unavailable ||
          (availability?.available === false && availability.code === "forbidden")
        }
        onClick={() => void publish()}
      >
        {busy ? "Publishing…" : recovering ? "Confirm notice" : "Publish fixture notice"}
      </ComposerParts.ActionButton>
      {message !== null && (
        <span className={styles.status} role="status" data-testid="federated-transaction-status">
          {message}
        </span>
      )}
    </div>
  );
}

export const uiPlugin: UiPlugin = {
  ...transactionIdentity,
  target: "web",
  contributions: [{ localId: "transaction", kind: "toolbar", Component: PublishNotice }],
};

export const runtimeIdentity = { useState, useComposerController, ComposerParts, useFeatureClient };
