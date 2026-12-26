import {
  BUILTIN_CHAT_POLICY_BINDING,
  type ThreadPolicyState,
} from "@t3tools/contracts/threadPolicy";
import {
  useFeatureClient,
  type FeatureScope,
  type FeatureThreadPolicyRebindRequest,
} from "@t3tools/plugin-api/feature-client";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import { useState, useSyncExternalStore } from "react";

import { controlsIdentity, reviewSelection } from "./threadPolicyControlsIdentity.ts";
import styles from "./threadPolicyControls.module.css";

const { kind, configVersion, config } = BUILTIN_CHAT_POLICY_BINDING;
const chatSelection = { kind, configVersion, config };

// The host remounts the toolbar on navigation. Keep the request until its own receipt settles.
const pending = new Map<string, FeatureThreadPolicyRebindRequest>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function remember(key: string, request: FeatureThreadPolicyRebindRequest | null) {
  if (request === null) pending.delete(key);
  else pending.set(key, request);
  for (const listener of listeners) listener();
}

function PolicyActions({ scope, owner }: { scope: FeatureScope; owner: string }) {
  const { threadPolicy } = useFeatureClient();
  const outstanding = useSyncExternalStore(subscribe, () => pending.get(owner));
  const [retry, setRetry] = useState<FeatureThreadPolicyRebindRequest>();
  const [state, setState] = useState<ThreadPolicyState>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const read = async () => {
    const result = await threadPolicy.read({ scope, limit: 5 });
    setState(result.ok ? result.value : undefined);
    setMessage(
      !result.ok
        ? "Could not read this policy."
        : result.value.availability.available
          ? ""
          : "Policy unavailable. History retained.",
    );
  };

  const recover = async () => {
    if (!outstanding) return;
    const result = await threadPolicy.recover(outstanding);
    if (pending.get(owner) !== outstanding) return;
    if (!result.ok) {
      setMessage("Could not check the receipt.");
    } else if (result.value.status === "missing") {
      setRetry(outstanding);
      setMessage("No receipt yet. Check again or retry the same change.");
    } else {
      remember(owner, null);
      setState(undefined);
      setMessage(
        result.value.status === "committed"
          ? `Recovered revision ${result.value.binding.revision}.`
          : "Change rejected. Read the policy again.",
      );
    }
  };

  const rebind = async () => {
    if (pending.get(owner) !== outstanding) return;
    let request = outstanding;
    if (request === undefined) {
      if (!state) return;
      if (pending.size >= 128) {
        setMessage("Recover pending changes first.");
        return;
      }
      request = {
        scope,
        commandId: crypto.getRandomValues(new Uint32Array(4)).join("-"),
        expectedBindingRevision: state.binding.revision,
        selection: state.binding.kind.pluginId === kind.pluginId ? reviewSelection : chatSelection,
      };
      remember(owner, request);
    } else if (retry !== request) return;
    setState(undefined);
    const result = await threadPolicy.rebind(request);
    if (pending.get(owner) !== request) return;
    if (!result.ok && (result.uncertain || outstanding !== undefined)) {
      setMessage("Change unconfirmed. Check its receipt.");
      return;
    }
    remember(owner, null);
    setMessage(
      result.ok
        ? `Saved revision ${result.value.binding.revision}.`
        : result.refusal?.reason === "busy"
          ? "Finish or cancel work first."
          : "Change refused. Read the policy again.",
    );
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setRetry(undefined);
    setMessage("");
    try {
      await action();
    } catch {
      setMessage(
        pending.has(owner) ? "Change unconfirmed. Check its receipt." : "Policy unavailable.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.action} data-testid="thread-policy-controls">
      <ComposerParts.ActionButton
        disabled={busy || !threadPolicy.availability(scope, "read").available}
        onClick={() => void run(read)}
      >
        Read policy
      </ComposerParts.ActionButton>
      {state && (
        <span className={styles.status} data-testid="thread-policy-current">
          {state.binding.kind.localId} · revision {state.binding.revision}. History:{" "}
          {state.history.entries.map((entry) => entry.binding.revision).join(", ")}
        </span>
      )}
      {outstanding && (
        <ComposerParts.ActionButton
          disabled={busy || !threadPolicy.availability(scope, "recover").available}
          onClick={() => void run(recover)}
        >
          Check receipt
        </ComposerParts.ActionButton>
      )}
      {(outstanding ? retry === outstanding : state !== undefined) && (
        <ComposerParts.ActionButton
          disabled={busy || !threadPolicy.availability(scope, "rebind").available}
          onClick={() => void run(rebind)}
        >
          {outstanding
            ? "Retry change"
            : state?.binding.kind.pluginId === kind.pluginId
              ? "Use review"
              : "Use chat"}
        </ComposerParts.ActionButton>
      )}
      <span role="status" className={styles.status} data-testid="thread-policy-status">
        {message || (outstanding && !busy ? "Change unconfirmed." : "")}
      </span>
    </div>
  );
}

function ThreadPolicyControls() {
  const {
    snapshot: { environmentId, projectId, threadId },
  } = useComposerController();
  if (threadId === null || projectId === null) return null;
  const scope = { environmentId, projectId, threadId };
  const owner = JSON.stringify(scope);
  return <PolicyActions key={owner} owner={owner} scope={scope} />;
}

export const uiPlugin: UiPlugin = {
  ...controlsIdentity,
  target: "web",
  contributions: [{ localId: "policy", kind: "toolbar", Component: ThreadPolicyControls }],
};
