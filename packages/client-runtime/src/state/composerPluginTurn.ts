// tla/plugin-turn.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** A turn that implements a plan names it, so the server can refuse one already implemented. */
export function pluginTurnSourcePlan<ThreadId, PlanId>(
  implementsPlanId: string | undefined,
  threadId: ThreadId,
  plan: { readonly id: PlanId } | null,
) {
  return implementsPlanId !== undefined && plan !== null
    ? { sourceProposedPlan: { threadId, planId: plan.id } }
    : {};
}

/** Only an empty thread is removed: once a turn started, its thread has work in it. */
export function removesNewThread(created: boolean, turnStarted: boolean) {
  return created && !turnStarted;
}
