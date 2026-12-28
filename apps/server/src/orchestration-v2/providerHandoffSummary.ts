import type {
  OrchestrationV2ContextHandoff,
  OrchestrationV2HistoricalMessage,
} from "@t3tools/contracts/orchestrationV2";
import { renderHistory } from "@t3tools/provider-core/server/handoffBudget";

// Stored rows keep the header they were written with, which named the full source on every message.
// This must stay byte for byte what those releases wrote, whatever `renderHistory` does today.
const renderLegacyTranscript = (messages: ReadonlyArray<OrchestrationV2HistoricalMessage>) =>
  messages
    .map(
      (message) =>
        `\n\n[Historical ${message.role}; ${message.kind}; thread=${message.threadId}; run=${message.runId ?? "imported"}; item=${message.itemId}; provider-thread=${message.providerThreadId ?? "none"}; status=${message.status}${message.runStatus === undefined ? "" : `; run-status=${message.runStatus}`}]\n${message.text}`,
    )
    .join("");

export function compactProviderHandoffSummary(
  handoff: Pick<OrchestrationV2ContextHandoff, "strategy" | "history">,
  summary: string,
): string | null {
  if (
    (handoff.strategy !== "delta_since_target_last_seen" &&
      handoff.strategy !== "full_thread_summary") ||
    handoff.history === undefined ||
    handoff.history.messages.length === 0
  ) {
    return null;
  }
  const { history } = handoff;
  const transcript = [
    renderHistory(history.messages, ""),
    renderLegacyTranscript(history.messages),
  ].find((rendered) => summary.endsWith(rendered));
  if (transcript === undefined) return null;
  const receipt = summary.slice(0, -transcript.length);
  const selected = history.messages.length;
  const omitted = history.omittedItems;
  // Older releases wrote "1 items".
  const counts = [
    `Selected ${selected} intact items; omitted ${omitted} items.`,
    `Selected ${selected} intact ${selected === 1 ? "item" : "items"}; omitted ${omitted} ${omitted === 1 ? "item" : "items"}.`,
  ];
  return counts.some((count) => receipt.startsWith(`${history.coverage}\n${count} `))
    ? receipt
    : null;
}
