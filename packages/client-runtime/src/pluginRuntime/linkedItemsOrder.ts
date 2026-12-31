// tla/linked-items-arrangement.tla.ts model-checks these functions, so this file imports nothing at
// runtime.

/** Where each id was ordered. Unmentioned ids come after all of them. */
export const rankOf = (ids: ReadonlyArray<string>) => {
  const ranks = new Map<string, number>();
  for (const id of ids) if (!ranks.has(id)) ranks.set(id, ranks.size);
  return (id: string) => ranks.get(id) ?? ranks.size;
};

export function withoutHidden<Row>(
  rows: ReadonlyArray<Row>,
  hidden: ReadonlySet<string>,
  idOf: (row: Row) => string,
): ReadonlyArray<Row> {
  return hidden.size === 0 ? rows : rows.filter((row) => !hidden.has(idOf(row)));
}

/** A stack moves as one group, to where its first layer was ordered. Its layers keep their order. */
export function orderStacks<Line extends { readonly chainKey: string }>(
  lines: ReadonlyArray<Line>,
  orderedIds: ReadonlyArray<string>,
  idOf: (line: Line) => string,
): ReadonlyArray<Line> {
  const rank = rankOf(orderedIds);
  const chainRanks = new Map<string, number>();
  for (const line of lines) {
    if (!chainRanks.has(line.chainKey)) chainRanks.set(line.chainKey, rank(idOf(line)));
  }
  return [...lines].sort(
    (left, right) => (chainRanks.get(left.chainKey) ?? 0) - (chainRanks.get(right.chainKey) ?? 0),
  );
}
