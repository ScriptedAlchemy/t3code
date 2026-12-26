import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { reportLabel } from "@t3tools/provider-core/server/notification";

/**
 * Whether a run's prompt certainly never left this host. A start stores its run as running before
 * it hands the prompt over, and event cleanup keeps every such event. `history` is the statuses the
 * thread's events recorded for the run: older versions set the run itself back to starting when
 * they shut down. Without a history there is no proof.
 */
export const promptWasNeverSent = (
  run: Pick<OrchestrationV2Run, "status" | "startedAt">,
  history: ReadonlyArray<OrchestrationV2Run["status"]>,
) =>
  run.status === "starting" &&
  run.startedAt === null &&
  history.includes("starting") &&
  !history.includes("running");

/** Shown in the thread whose prompt a restart cut. The prompt itself stays in that thread. */
export const unattendedPromptNotice = (prompt: string, trigger: "startup" | "shutdown") => {
  const label = reportLabel(prompt);
  return `T3 Code ${trigger === "startup" ? "restarted" : "shut down"} while sending this prompt, so the agent may already have it. It was not sent again. Check what was done first. Only a person should press Resume, or copy the prompt from this thread and send it.${label === undefined ? "" : ` Prompt: "${label}"`}`;
};

export const UNATTENDED_PROMPT_WAKE_PREFIX = "message:unattended-prompt:";

/**
 * Recovery treats this wake as an unattended prompt too, unlike other notifications. The
 * orchestrator drops it when its thread was closed or stopped.
 */
export const isUnattendedPromptWake = (messageId: MessageId) =>
  messageId.startsWith(UNATTENDED_PROMPT_WAKE_PREFIX);
