import { useFeatureClient, type FeatureScope } from "@t3tools/plugin-api/feature-client";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import { useEffect, useRef, useState } from "react";

import {
  transactionCommand,
  transactionDomain,
  transactionIdentity,
} from "./transactionMetadata.ts";
import styles from "./thread-context.module.css";
import notice from "./transaction.module.css";

const outstanding = new Map<string, string>();

function PublishNotice() {
  const { snapshot } = useComposerController();
  const { environmentId, projectId, threadId } = snapshot;
  if (projectId === null || threadId === null) return null;
  const scope = { environmentId, projectId, threadId };
  const owner = JSON.stringify(scope);
  return <ThreadNotice key={owner} owner={owner} scope={scope} canEdit={snapshot.canEdit} />;
}

function ThreadNotice({
  owner,
  scope,
  canEdit,
}: {
  readonly owner: string;
  readonly scope: FeatureScope;
  readonly canEdit: boolean;
}) {
  const client = useFeatureClient();
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const recovering = outstanding.has(owner);
  const availability = client.commandAvailability(
    transactionIdentity,
    transactionDomain.localId,
    transactionCommand,
    scope,
  );
  const unavailable =
    !availability.available &&
    (!recovering || availability.code === "forbidden" || availability.code === "invalid-scope");
  const message = unavailable
    ? "Publishing unavailable."
    : (feedback ?? (recovering && !busy ? "May be saved." : null));

  useEffect(() => () => pending.current?.abort(), []);

  const publish = async () => {
    if (pending.current || unavailable || !canEdit) return;
    const previous = outstanding.get(owner);
    if (previous === undefined && outstanding.size >= 128) {
      setFeedback("Confirm pending notices first.");
      return;
    }
    const commandId = previous ?? globalThis.crypto.getRandomValues(new Uint32Array(4)).join("-");
    outstanding.set(owner, commandId);
    const abort = new AbortController();
    pending.current = abort;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await client.command(
        transactionIdentity,
        transactionDomain.localId,
        transactionCommand,
        {},
        { scope, commandId, signal: abort.signal },
      );
      if (abort.signal.aborted) return;
      if (result.ok) {
        outstanding.delete(owner);
        setFeedback(result.replayed ? "Already posted." : `Notice ${result.value.count} posted.`);
      } else if (result.uncertain || previous !== undefined) {
        setFeedback(result.code === "forbidden" ? "No access." : "May be saved.");
      } else {
        outstanding.delete(owner);
        setFeedback("Notice rejected.");
      }
    } catch {
      if (!abort.signal.aborted) setFeedback("May be saved.");
    } finally {
      pending.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  };

  const verb = recovering ? "Retry" : "Post";
  return (
    <div className={`${styles.action} ${notice.action}`} data-testid="federated-transaction-item">
      <ComposerParts.ActionButton
        data-testid="federated-transaction"
        aria-label={busy ? "Posting notice" : `${verb} notice`}
        disabled={busy || !canEdit || unavailable}
        onClick={() => void publish()}
      >
        <span className={notice.label}>
          {busy ? "…" : verb}
          {!busy && <span className={notice.suffix}> notice</span>}
        </span>
      </ComposerParts.ActionButton>
      {message !== null && (
        <span
          className={`${styles.status} ${notice.status}`}
          role="status"
          data-testid="federated-transaction-status"
        >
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
