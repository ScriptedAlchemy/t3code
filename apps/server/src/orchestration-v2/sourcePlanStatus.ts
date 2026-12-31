// tla/plugin-turn.tla.ts model-checks this function, so this file imports nothing at runtime.

/** A turn may implement only a plan that nothing has implemented yet. */
export function refusesSourcePlan(plan: { readonly status: string } | null) {
  return plan !== null && plan.status !== "active";
}
