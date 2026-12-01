import {
  BUILTIN_CHAT_POLICY_BINDING,
  type ThreadPolicySelection,
  type ThreadPolicyState,
} from "@t3tools/contracts";
import {
  useFeatureClient,
  type FeatureScope,
  type FeatureThreadPolicyRebindRequest,
} from "@t3tools/plugin-api/feature-client";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { useEffect, useRef, useState } from "react";

import { threadPolicyDeclaration, threadPolicyIdentity } from "./threadPolicyMetadata.ts";
import { createThreadPolicyRecovery } from "./threadPolicyRecovery.ts";
import styles from "./thread-context.module.css";

// Pending mutations retain their complete request across navigation until a receipt resolves them.
const outstanding = createThreadPolicyRecovery(SecureRandom.uuidV4Unsafe);
const keyOf = (scope: FeatureScope) =>
  JSON.stringify([scope.environmentId, scope.projectId, scope.threadId]);
const reviewSelection: ThreadPolicySelection = {
  kind: {
    pluginId: threadPolicyIdentity.pluginId,
    localId: threadPolicyDeclaration.localId,
    contractVersion: threadPolicyDeclaration.contractVersion,
  },
  configVersion: threadPolicyDeclaration.configVersion,
  config: { label: "Scoped review" },
};
const chatSelection: ThreadPolicySelection = {
  kind: BUILTIN_CHAT_POLICY_BINDING.kind,
  configVersion: BUILTIN_CHAT_POLICY_BINDING.configVersion,
  config: BUILTIN_CHAT_POLICY_BINDING.config,
};

function ThreadPolicyControls() {
  const { threadPolicy } = useFeatureClient();
  const { controller, snapshot } = useComposerController();
  const mounted = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [policy, setPolicy] = useState<{ key: string; value: ThreadPolicyState } | null>(null);
  const [feedback, setFeedback] = useState<{ key: string; message: string } | null>(null);
  const scope =
    snapshot.projectId === null || snapshot.threadId === null
      ? null
      : {
          environmentId: snapshot.environmentId,
          projectId: snapshot.projectId,
          threadId: snapshot.threadId,
        };
  const key = scope === null ? null : keyOf(scope);
  const stored = scope === null ? undefined : outstanding.get(scope);
  const current = policy?.key === key ? policy.value : null;
  const busy = key !== null && busyKey === key;
  const canRead = scope !== null && threadPolicy.availability(scope, "read").available;
  const canRebind = scope !== null && threadPolicy.availability(scope, "rebind").available;
  const canRecover = scope !== null && threadPolicy.availability(scope, "recover").available;
  const message =
    feedback?.key === key
      ? feedback.message
      : stored === undefined
        ? null
        : "The previous policy change is unconfirmed. Recover it before making another.";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancels transport and prevents a disposed contribution from publishing local results.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.current?.abort();
      pending.current = null;
    };
  }, []);

  const run = async (action: "read" | "rebind" | "recover", selection?: ThreadPolicySelection) => {
    const captured = controller.getSnapshot();
    if (pending.current !== null || captured.projectId === null || captured.threadId === null)
      return;
    const capturedScope = {
      environmentId: captured.environmentId,
      projectId: captured.projectId,
      threadId: captured.threadId,
    };
    const ownerKey = keyOf(capturedScope);
    let request: FeatureThreadPolicyRebindRequest | undefined;
    let retrying = false;
    if (action !== "read") {
      const previous = outstanding.get(capturedScope);
      if (action === "recover") {
        if (previous === undefined) return;
        request = previous.request;
      } else {
        if (previous?.recoveryRequired) return;
        if (previous !== undefined) {
          request = previous.request;
          retrying = true;
        } else {
          if (policy?.key !== ownerKey || selection === undefined) return;
          request = outstanding.begin(
            capturedScope,
            policy.value.binding.revision,
            selection,
          )?.request;
          if (request === undefined) {
            setFeedback({
              key: ownerKey,
              message: "Recover pending policy changes before starting another.",
            });
            return;
          }
        }
        outstanding.dispatched(request);
      }
    }
    const abort = new AbortController();
    pending.current = abort;
    setBusyKey(ownerKey);
    setFeedback(null);
    const ownsResult = () => {
      const value = controller.getSnapshot();
      return (
        value.environmentId === capturedScope.environmentId &&
        value.projectId === capturedScope.projectId &&
        value.threadId === capturedScope.threadId
      );
    };
    const unsubscribe = controller.subscribe(() => {
      if (!ownsResult()) abort.abort();
    });
    const show = (message: string) => {
      if (!abort.signal.aborted && mounted.current && ownsResult())
        setFeedback({ key: ownerKey, message });
    };
    try {
      if (action === "read") {
        const result = await threadPolicy.read({
          scope: capturedScope,
          limit: 5,
          signal: abort.signal,
        });
        if (result.ok && !abort.signal.aborted && mounted.current && ownsResult()) {
          setPolicy({ key: ownerKey, value: result.value });
          show(
            result.value.availability.available
              ? "Policy and recent history loaded."
              : "Policy code is unavailable. Its saved selection and history are retained.",
          );
        } else if (!result.ok) show("This session could not read the thread policy.");
        return;
      }
      if (request === undefined) return;
      if (action === "recover") {
        const result = await threadPolicy.recover(request, { signal: abort.signal });
        if (!result.ok) {
          show("The previous change is still unconfirmed. Recover it before making another.");
          return;
        }
        if (result.value.status === "missing") {
          outstanding.missing(request);
          show("No recorded policy change was found. Retry the original change.");
        } else {
          outstanding.settle(request);
          if (mounted.current && ownsResult()) setPolicy(null);
          show(
            result.value.status === "committed"
              ? `Recovered the saved policy change at revision ${result.value.binding.revision}. Read the policy to refresh it.`
              : "The policy change was rejected. Read the policy before trying again.",
          );
        }
        return;
      }
      const result = await threadPolicy.rebind(request, { signal: abort.signal });
      outstanding.settleMutation(request, retrying, result);
      if (result.ok || (!retrying && !result.uncertain)) {
        if (mounted.current && ownsResult()) setPolicy(null);
      }
      show(
        result.ok
          ? `Policy change saved at revision ${result.value.binding.revision}. Read the policy to refresh it.`
          : result.uncertain || retrying
            ? "The policy may have changed. Recover its receipt before making another change."
            : result.refusal?.reason === "busy"
              ? "Finish or cancel unfinished work before changing this policy."
              : result.refusal?.reason === "stale-binding"
                ? "The policy changed. Read it again before making a new change."
                : result.code === "forbidden"
                  ? "This session cannot change the thread policy."
                  : "The policy change was refused. Read the policy before trying again.",
      );
    } catch {
      show(
        action === "read"
          ? "This session could not read the thread policy."
          : "The previous change is still unconfirmed. Recover it before making another.",
      );
    } finally {
      unsubscribe();
      if (pending.current === abort) {
        pending.current = null;
        if (mounted.current) setBusyKey(null);
      }
    }
  };

  return (
    <div className={styles.action} data-testid="federated-thread-policy-controls">
      <ComposerParts.ActionButton
        data-testid="thread-policy-read"
        disabled={busy || !canRead}
        onClick={() => void run("read")}
      >
        Read thread policy
      </ComposerParts.ActionButton>
      <ComposerParts.ActionButton
        data-testid="thread-policy-review"
        disabled={busy || !canRebind || current === null || stored !== undefined}
        onClick={() => void run("rebind", reviewSelection)}
      >
        Use review policy
      </ComposerParts.ActionButton>
      <ComposerParts.ActionButton
        data-testid="thread-policy-chat"
        disabled={busy || !canRebind || current === null || stored !== undefined}
        onClick={() => void run("rebind", chatSelection)}
      >
        Use chat policy
      </ComposerParts.ActionButton>
      {stored !== undefined && (
        <ComposerParts.ActionButton
          data-testid="thread-policy-recover"
          disabled={busy || (stored.recoveryRequired ? !canRecover : !canRebind)}
          onClick={() => void run(stored.recoveryRequired ? "recover" : "rebind")}
        >
          {stored.recoveryRequired ? "Recover policy change" : "Retry original policy change"}
        </ComposerParts.ActionButton>
      )}
      {current !== null && (
        <span className={styles.status} data-testid="thread-policy-current">
          {current.binding.kind.pluginId}/{current.binding.kind.localId}, revision{" "}
          {current.binding.revision}. Recent revisions:{" "}
          {current.history.entries.map((entry) => entry.binding.revision).join(", ")}.
        </span>
      )}
      {message !== null && (
        <span className={styles.status} role="status" data-testid="thread-policy-status">
          {message}
        </span>
      )}
    </div>
  );
}

export const uiPlugin: UiPlugin = {
  ...threadPolicyIdentity,
  target: "web",
  contributions: [{ localId: "thread-policy", kind: "toolbar", Component: ThreadPolicyControls }],
};

export const runtimeIdentity = { useState, useComposerController, ComposerParts, useFeatureClient };
