interface WakeSession {
  readonly id: string;
  readonly ownerNodeId: string | null;
  readonly providerInstanceId: string;
  readonly lastRunOrdinal: number | null;
}

/** A run drains a buffered wake only on the session that sent it. Text prompts any session. */
export type WakeDelivery = "buffered" | "text";

// wakeDelivery.tla.ts model-checks these functions, so this file must import nothing at runtime.
export function chooseWakeDelivery(input: {
  readonly source: string;
  readonly active: string | null;
  readonly selectedInstance: string;
  readonly sessions: ReadonlyArray<WakeSession>;
}): WakeDelivery {
  const active = input.sessions.find((session) => session.id === input.active);
  if (active === undefined) return "buffered";
  // The picker can already name another instance; that run resumes its latest session.
  const destination =
    active.providerInstanceId === input.selectedInstance
      ? active
      : input.sessions
          .filter(
            (session) =>
              session.providerInstanceId === input.selectedInstance && session.ownerNodeId === null,
          )
          .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0];
  return destination?.id === input.source ? "buffered" : "text";
}

/** Whether no run will drain the wake. `run` is null when its dispatch created none. */
export function isWakeStranded(
  source: string,
  delivery: WakeDelivery,
  run: { readonly session: string | null; readonly endedUnstarted: boolean } | null,
): boolean {
  return delivery === "text" || run === null || run.endedUnstarted || run.session !== source;
}
