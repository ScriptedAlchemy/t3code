// Review probe: is a "delivery not confirmed" notice visible under each tool-call visibility?
import { MessageId, RunId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";
import type { TimelineEntry } from "../../session-logic";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const runId = RunId.make("run-1");
const message = (id: string, role: "user" | "assistant", s: number): TimelineEntry => ({
  id, kind: "message", createdAt: at(s),
  message: { id: MessageId.make(id), role, text: id, runId: role === "user" ? null : runId, createdAt: at(s), updatedAt: at(s), streaming: false },
});
const notice: TimelineEntry = {
  id: "notice", kind: "work", createdAt: at(30),
  entry: { id: "notice", createdAt: at(30), runId, label: "Resend your steer if ...", tone: "info", itemType: "system_notice", toolLifecycleStatus: "completed", sourceActivityKind: "runtime.warning" },
} as TimelineEntry;

it.each(["showAll", "hideSuccessful", "hideAll", "zen"] as const)("notice under %s", (toolCallVisibility) => {
  const ids = deriveMessagesTimelineRows({
    timelineEntries: [message("user", "user", 0), message("final", "assistant", 20), notice],
    expandedRunIds: new Set(),
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    toolCallVisibility,
  }).flatMap((row) => (row.kind === "work" ? row.groupedEntries.map((e) => e.id) : [row.id]));
  console.log("VIS", toolCallVisibility, JSON.stringify(ids));
  expect(ids).toContain("notice");
});
