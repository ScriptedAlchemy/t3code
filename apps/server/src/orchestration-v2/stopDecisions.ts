// tla/stop-commit.tla.ts and tla/stop-retry.tla.ts model-check these, so this file imports nothing at runtime.
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

/** The run a thread's Stop interrupts. */
export const liveStopTarget = <Run extends Pick<OrchestrationV2Run, "status">>(
  runs: ReadonlyArray<Run>,
): Run | undefined =>
  runs.findLast(
    (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
  );

/** Stop makes queued policy work and automatic wakes ineligible; anything else waits for a person. */
export const queuedRunOnStop = (
  run: Pick<OrchestrationV2Run, "status" | "queueHeld" | "policyWork">,
  message: { readonly buffered: boolean; readonly unattendedWake: boolean },
): "keep" | "cancel" | "hold" => {
  if (run.status !== "queued") return "keep";
  if (run.policyWork !== undefined || message.buffered || message.unattendedWake) return "cancel";
  return run.queueHeld === true ? "keep" : "hold";
};

/** The runs whose completion wakes Stop closes: those still owed a result of their own tasks. */
export const stopCohortRunIds = <Id>(
  initial: ReadonlyArray<Id>,
  runs: ReadonlyArray<{
    readonly id: Id;
    readonly delegatedCompletion?: { readonly delivery: unknown } | undefined;
  }>,
  tasks: ReadonlyArray<{
    readonly origin: string;
    readonly runId: Id | null;
    readonly completionDelivery?: { readonly state: string } | undefined;
  }>,
): Set<Id> => {
  const cohortRunIds = new Set(initial);
  for (const run of runs) {
    if (run.delegatedCompletion?.delivery != null) cohortRunIds.add(run.id);
  }
  for (const task of tasks) {
    const delivery = task.completionDelivery?.state;
    if (
      task.origin === "app_owned" &&
      task.runId !== null &&
      delivery !== "acknowledged" &&
      delivery !== "delivered" &&
      delivery !== "disposed"
    ) {
      cohortRunIds.add(task.runId);
    }
  }
  return cohortRunIds;
};

export const preparedRunAccepts = (
  commandType:
    | "prepared-run.release"
    | "prepared-run.progress"
    | "prepared-run.fail"
    | "prepared-run.retry",
  status: OrchestrationV2Run["status"],
): boolean =>
  commandType === "prepared-run.retry"
    ? status === "failed" || status === "interrupted"
    : status === "preparing";

/** Retry reuses the run, so an earlier failure or Stop recorded on it must stop applying. */
export const retryCancelsItem = <Item extends { readonly type: string }>(
  item: Item,
  failureItem: Item | undefined,
): boolean =>
  item === failureItem ||
  item.type === "run_interrupt_request" ||
  item.type === "run_interrupt_result";

/** Retry also lifts the thread's policy Stop fence from the run it puts back in preparation. */
export const retryReopensRun = (commandType: string, status: string): boolean =>
  commandType === "prepared-run.retry" && status === "preparing";
