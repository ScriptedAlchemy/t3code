import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import { defineFeatureSubscription } from "@t3tools/plugin-api/feature-subscription";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { useEffect, useRef, useState } from "react";

import {
  IndexState,
  indexCancel,
  indexDomain,
  indexIdentity,
  indexStart,
  indexSubscription,
} from "./metadata.ts";
import styles from "./index-progress.module.css";

const progress = defineFeatureSubscription({ ...indexSubscription, state: IndexState });
type PendingCommand = { readonly commandId: string; readonly name: "start" | "cancel" };
// A cancelled observer does not own durable work or erase an uncertain command's receipt ID.
const outstanding = new Map<string, PendingCommand>();

function IndexProgress() {
  const client = useFeatureClient();
  const { controller, snapshot } = useComposerController();
  const mounted = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const resume = useRef<{ readonly key: string; readonly cursor: string } | null>(null);
  const [view, setView] = useState<{ readonly key: string; readonly state: IndexState } | null>(
    null,
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  const { environmentId, projectId, threadId } = snapshot;
  const scope =
    projectId === null || threadId === null ? null : { environmentId, projectId, threadId };
  const key = JSON.stringify([environmentId, projectId, threadId]);
  const state = view?.key === key ? view.state : null;
  const recovery = outstanding.get(key);
  const command =
    (recovery?.name ?? (state?.status === "running" ? "cancel" : "start")) === "cancel"
      ? indexCancel
      : indexStart;
  const availability =
    scope === null
      ? null
      : client.commandAvailability(indexIdentity, indexDomain.localId, command, scope);
  const unavailable = availability?.available !== true && recovery === undefined;
  const busy = busyKey === key;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Disposing the contribution cancels its transport without cancelling committed index work.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.current?.abort();
      pending.current = null;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The host stream owns reconnects; this effect binds its observer and cursor to the current composer scope.
  useEffect(() => {
    if (projectId === null || threadId === null) return;
    const abort = new AbortController();
    const ownsResult = () => {
      const current = controller.getSnapshot();
      return (
        current.environmentId === environmentId &&
        current.projectId === projectId &&
        current.threadId === threadId
      );
    };
    const unsubscribe = controller.subscribe(() => {
      if (!ownsResult()) abort.abort();
    });
    const previous = resume.current?.key === key ? resume.current.cursor : undefined;
    void client
      .watch(indexIdentity, progress, {
        scope: { environmentId, projectId, threadId },
        signal: abort.signal,
        ...(previous === undefined ? {} : { cursor: previous }),
        onUpdate: (update, context) => {
          if (abort.signal.aborted || context.signal.aborted || !ownsResult()) return;
          if (update.type === "resync") {
            resume.current = null;
            setFeedback({ key, message: "Refreshing index progress…" });
            return;
          }
          setView({ key, state: update.snapshot.state });
          resume.current = { key, cursor: update.cursor };
          setFeedback(null);
        },
      })
      .then((result) => {
        if (!result.ok && !abort.signal.aborted && ownsResult()) {
          setFeedback({
            key,
            message:
              result.code === "forbidden"
                ? "This session cannot read index progress."
                : "Index progress is unavailable.",
          });
        }
      })
      .catch(() => {
        if (!abort.signal.aborted && ownsResult())
          setFeedback({ key, message: "Index progress is unavailable." });
      });
    return () => {
      abort.abort();
      unsubscribe();
    };
  }, [client, controller, environmentId, projectId, threadId, key]);

  const execute = async () => {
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
    if (ownerKey !== key) return;
    const previous = outstanding.get(ownerKey);
    if (previous === undefined && outstanding.size >= 128) {
      setFeedback({
        key: ownerKey,
        message: "Confirm pending index actions before starting another.",
      });
      return;
    }
    const attempt: PendingCommand = previous ?? {
      commandId: SecureRandom.uuidV4Unsafe(),
      name: command.localId === "cancel" ? "cancel" : "start",
    };
    outstanding.set(ownerKey, attempt);
    const abort = new AbortController();
    pending.current = abort;
    setBusyKey(ownerKey);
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
        indexIdentity,
        indexDomain.localId,
        attempt.name === "cancel" ? indexCancel : indexStart,
        {},
        { scope: capturedScope, commandId: attempt.commandId, signal: abort.signal },
      );
      if (
        outstanding.get(ownerKey) === attempt &&
        (result.ok || (previous === undefined && !result.uncertain))
      )
        outstanding.delete(ownerKey);
      if (abort.signal.aborted || !mounted.current || !ownsResult()) return;
      setFeedback(
        result.ok
          ? null
          : {
              key: ownerKey,
              message: outstanding.has(ownerKey)
                ? "Confirm the previous index action before starting another."
                : result.code === "forbidden"
                  ? "This session cannot change the index."
                  : "The index action could not complete.",
            },
      );
    } catch {
      if (mounted.current && ownsResult())
        setFeedback({
          key: ownerKey,
          message: "Confirm the previous index action before starting another.",
        });
    } finally {
      unsubscribe();
      if (pending.current === abort) {
        pending.current = null;
        if (mounted.current) setBusyKey(null);
      }
    }
  };

  const message =
    feedback?.key === key
      ? feedback.message
      : state === null
        ? "Connecting to index…"
        : state.status === "completed"
          ? `Indexed ${state.completed}/${state.total} files · ${state.symbols} symbols`
          : state.status === "running"
            ? `Index progress ${state.completed}/${state.total} files`
            : state.status === "failed"
              ? "Index failed. Start again to retry."
              : state.status === "cancelled"
                ? `Stopped after ${state.completed}/${state.total} files`
                : "Fixture index ready";
  return (
    <div className={styles.action} data-testid="federated-index-item">
      <ComposerParts.ActionButton
        data-testid="federated-index"
        disabled={
          busy ||
          !snapshot.canEdit ||
          scope === null ||
          unavailable ||
          (state === null && recovery === undefined) ||
          (availability?.available === false && availability.code === "forbidden")
        }
        onClick={() => void execute()}
      >
        {busy
          ? command.localId === "cancel"
            ? "Stopping…"
            : "Starting…"
          : recovery !== undefined
            ? "Confirm index action"
            : state?.status === "running"
              ? "Stop indexing"
              : state?.status === "failed"
                ? "Retry index"
                : "Index fixture"}
      </ComposerParts.ActionButton>
      <span className={styles.status} role="status" data-testid="federated-index-status">
        {message}
      </span>
    </div>
  );
}

export const uiPlugin: UiPlugin = {
  ...indexIdentity,
  target: "web",
  contributions: [{ localId: "index", kind: "toolbar", Component: IndexProgress }],
};

export const runtimeIdentity = { useState, useComposerController, ComposerParts, useFeatureClient };
