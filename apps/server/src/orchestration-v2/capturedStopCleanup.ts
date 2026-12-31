// tla/delegated-stop.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** What a parent's Stop captured of one child thread when it committed. */
interface CapturedThread<RunIdType extends string = string> {
  readonly settled?: true | undefined;
  readonly lastRunOrdinal: number;
  readonly runs: ReadonlyArray<{ readonly runId: RunIdType; readonly attemptId: string | null }>;
}

interface RunAttempt {
  readonly id: string;
  readonly activeAttemptId: string | null;
}

/** A delayed cleanup of a legacy Stop, which has no captured scope, has no safe targets. */
export function hasStopTargets<Scope>(scope: Scope | undefined): scope is Scope {
  return scope !== undefined;
}

function wasCaptured(captured: CapturedThread, run: RunAttempt): boolean {
  return captured.runs.some(
    (entry) => entry.runId === run.id && entry.attemptId === run.activeAttemptId,
  );
}

/** A thread-wide Stop would hold a later user run, so cleanup then stops only the captured ones. */
export function stopsCapturedSourcesOnly(
  captured: CapturedThread,
  runs: ReadonlyArray<RunAttempt & { readonly ordinal: number }>,
): boolean {
  return (
    captured.settled === true ||
    runs.some((run) => run.ordinal > captured.lastRunOrdinal || !wasCaptured(captured, run))
  );
}

/** The runs cleanup looks at when it stops only the captured ones. */
export function capturedSourceRunIds<RunIdType extends string>(
  captured: CapturedThread<RunIdType>,
  pendingChildSources: ReadonlyArray<RunIdType> | undefined,
): ReadonlyArray<RunIdType> {
  return captured.settled === true
    ? captured.runs.map((entry) => entry.runId)
    : (pendingChildSources ?? []);
}

/** How cleanup interrupts one of those runs, or undefined when it leaves the run alone. */
export function capturedSourceInterrupt(
  captured: CapturedThread,
  source: RunAttempt & {
    readonly rootNodeId: string | null;
    readonly providerThreadId: string | null;
  },
  state: { readonly live: boolean; readonly executed: boolean },
) {
  if (
    // Stop already asked the provider to end a run it settled while live.
    (captured.settled === true && state.live) ||
    !state.executed ||
    source.rootNodeId === null ||
    source.providerThreadId === null ||
    !wasCaptured(captured, source)
  )
    return undefined;
  // A settled source can delegate again once the later run is held, so it is marked even when it
  // owns no background work yet.
  return { allowAlreadySettled: true, markSettled: true } as const;
}

/**
 * The runs of a captured child that the Stop's own commit marks. A remote follow-up may use the
 * last executed run even after it completes and later queued work makes the cleanup walk skip the
 * child.
 */
export function remoteFollowUpSources<Run extends { readonly status: string }>(
  settled: boolean,
  subagents: ReadonlyArray<{ readonly origin: string; readonly remoteChild?: unknown }>,
  runs: ReadonlyArray<Run>,
): ReadonlyArray<Run> {
  if (
    settled ||
    !subagents.some((task) => task.origin === "app_owned" && task.remoteChild !== undefined)
  )
    return [];
  return runs.filter((run) => run.status !== "queued");
}

/** Interrupting one run leaves the steers sent to another; a thread's Stop drops them all. */
export function steersReachedByInterrupt<RunIdType extends string>(
  command: { readonly type: string; readonly holdQueue?: boolean | undefined },
  runId: RunIdType,
) {
  return command.type === "run.interrupt" && command.holdQueue === true
    ? {}
    : { steerRunId: runId };
}
