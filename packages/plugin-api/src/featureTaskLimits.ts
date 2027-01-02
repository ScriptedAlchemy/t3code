// A TLA-ts model checks these rules, so this file imports nothing at runtime.
// The release check, the generation port and the task runner all read the limits here.

/** The longest one attempt of a task may take. */
export const FEATURE_TASK_MAX_TIMEOUT_MS = 30_000;

/**
 * The longest one attempt of a task that calls a model may take. A model can need minutes for one
 * answer, and such a task waits on the provider without holding anything else up.
 */
export const FEATURE_GENERATION_TASK_MAX_TIMEOUT_MS = 600_000;

/** What of a task's declaration decides how long it may run. */
export interface FeatureTaskTiming {
  readonly resourceClass?: string | undefined;
  readonly lane: string;
}

/**
 * The longest `timeoutMs` a task may declare. Only a model-calling task beside its thread's turns
 * gets the long limit: a `turn` task holds the thread's next turn, Stop and approvals until it
 * ends, so it stays short whatever it calls.
 */
export function featureTaskMaxTimeoutMs(task: FeatureTaskTiming): number {
  return task.resourceClass === "generation" && task.lane === "maintenance"
    ? FEATURE_GENERATION_TASK_MAX_TIMEOUT_MS
    : FEATURE_TASK_MAX_TIMEOUT_MS;
}

/**
 * The longest one generation request of a task may wait, and what it waits when it names no time:
 * as long as its task may run, and never less than the 30 seconds every request had before.
 */
export function featureGenerationMaxTimeoutMs(
  task: FeatureTaskTiming & { readonly timeoutMs: number },
): number {
  return Math.max(
    FEATURE_TASK_MAX_TIMEOUT_MS,
    Math.min(task.timeoutMs, featureTaskMaxTimeoutMs(task)),
  );
}
