// tla/phone-plugin-actions.tla.ts model-checks this function, so this file imports nothing at runtime.

/**
 * Whether two readings of a connection are the same to a query. A new session is not, so a query
 * that is read runs again on it and a lost answer does not leave it stale.
 */
export function sameQueryConnection<State extends object>(
  previousState: State,
  previousSession: unknown,
  nextState: State,
  nextSession: unknown,
): boolean {
  return (
    previousSession === nextSession &&
    (Object.keys(nextState) as Array<keyof State>).every((key) =>
      Object.is(previousState[key], nextState[key]),
    )
  );
}
