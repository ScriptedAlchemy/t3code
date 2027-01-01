import * as Schema from "effect/Schema";

import type { SidebarCollectionField } from "./uiMetadata.ts";

/** A loaded, host-authorized thread. Keys identify rows; they are not navigation commands. */
export interface SidebarCollectionThread {
  readonly key: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly title: string;
  readonly parentThreadId: string | null;
  /** Null when the server did not report enough information to identify the thread kind. */
  readonly policy: { readonly pluginId: string; readonly localId: string } | null;
}

export interface SidebarCollectionInput {
  readonly threads: ReadonlyArray<SidebarCollectionThread>;
  /** The routed thread and its listed ancestor stay reachable even when a policy hides it. */
  readonly protectedKeys: ReadonlyArray<string>;
  /** Policies only see loaded rows. Their ordering and counts cannot describe unloaded history. */
  readonly hasUnloadedSettledThreads: boolean;
}

const Keys = Schema.Array(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024)));
export const SidebarCollectionPatch = Schema.Struct({
  hiddenKeys: Schema.optionalKey(Keys),
  /** A partial order of loaded rows. Unmentioned rows keep their relative host order. */
  orderedKeys: Schema.optionalKey(Keys),
});
export type SidebarCollectionPatch = typeof SidebarCollectionPatch.Type;
const decodePatch = Schema.decodeUnknownSync(SidebarCollectionPatch, { onExcessProperty: "error" });

export interface SidebarCollectionContribution {
  readonly localId: string;
  readonly kind: "sidebar.collection";
  /** Must be pure and synchronous: the host runs it while deriving the thread list. */
  readonly select: (input: SidebarCollectionInput) => SidebarCollectionPatch;
}

export interface SidebarCollectionPolicy {
  readonly id: string;
  /** The release that registered it, so a host can run only releases it admits. */
  readonly pluginId?: string;
  readonly releaseId?: string;
  readonly fields: ReadonlyArray<SidebarCollectionField>;
  readonly select: SidebarCollectionContribution["select"];
}

export interface SidebarCollectionResult {
  readonly filtersVisibility: boolean;
  readonly hiddenKeys: ReadonlySet<string>;
  readonly orderedKeys: ReadonlyArray<string>;
  readonly failedPolicies: ReadonlyArray<string>;
}

const EMPTY_RESULT: SidebarCollectionResult = Object.freeze({
  filtersVisibility: false,
  hiddenKeys: new Set<string>(),
  orderedKeys: Object.freeze([]),
  failedPolicies: Object.freeze([]),
});

/**
 * Runs policies in contribution order. A policy that throws, answers asynchronously, or names a
 * field or row it did not declare is skipped; the others still apply. Filters combine, but only the
 * first policy declaring `order` orders rows. If it fails, rows keep the host order.
 */
export function selectSidebarCollection(
  input: SidebarCollectionInput,
  policies: ReadonlyArray<SidebarCollectionPolicy>,
): SidebarCollectionResult {
  if (policies.length === 0) return EMPTY_RESULT;
  const orderOwner = policies.find((policy) => policy.fields.includes("order"));
  const keys = new Set(input.threads.map(({ key }) => key));
  const protectedKeys = new Set(input.protectedKeys);
  const hiddenKeys = new Set<string>();
  let orderedKeys: ReadonlyArray<string> = [];
  const failedPolicies: string[] = [];
  const captured: SidebarCollectionInput = Object.freeze({
    threads: Object.freeze(
      input.threads.map((thread) =>
        Object.freeze({ ...thread, policy: thread.policy && Object.freeze({ ...thread.policy }) }),
      ),
    ),
    protectedKeys: Object.freeze([...input.protectedKeys]),
    hasUnloadedSettledThreads: input.hasUnloadedSettledThreads,
  });
  for (const policy of policies) {
    try {
      const result: unknown = policy.select(captured);
      if (
        result &&
        typeof result === "object" &&
        "then" in result &&
        typeof result.then === "function"
      ) {
        void Promise.resolve(result).catch(() => {});
        throw new Error("A sidebar collection policy must return a synchronous patch.");
      }
      const patch = decodePatch(result);
      if (
        (patch.hiddenKeys !== undefined && !policy.fields.includes("visibility")) ||
        (patch.orderedKeys !== undefined && !policy.fields.includes("order")) ||
        [patch.hiddenKeys, patch.orderedKeys].some(
          (list) =>
            list !== undefined &&
            (new Set(list).size !== list.length || list.some((key) => !keys.has(key))),
        )
      )
        throw new Error("A sidebar collection policy returned an undeclared field or row.");
      for (const key of patch.hiddenKeys ?? []) {
        if (!protectedKeys.has(key)) hiddenKeys.add(key);
      }
      if (patch.orderedKeys !== undefined && policy === orderOwner)
        orderedKeys = Object.freeze([...patch.orderedKeys]);
    } catch {
      failedPolicies.push(policy.id);
    }
  }
  return Object.freeze({
    filtersVisibility: policies.some((policy) => policy.fields.includes("visibility")),
    hiddenKeys,
    orderedKeys,
    failedPolicies: Object.freeze(failedPolicies),
  });
}

/**
 * Applies a policy's partial order within one host section before that section is paginated.
 * With `scopeOf`, each scope that ranks any of these rows reorders only its own rows, in the places
 * they already hold; rows of a scope that ranks none keep their place. A client that asks each
 * environment's server separately passes its environment, so one server never moves another's rows.
 */
export function orderSidebarCollection<T>(
  rows: ReadonlyArray<T>,
  orderedKeys: ReadonlyArray<string>,
  keyOf: (row: T) => string,
  scopeOf?: (row: T) => string,
): ReadonlyArray<T> {
  if (orderedKeys.length === 0) return rows;
  const rank = new Map(orderedKeys.map((key, index) => [key, index]));
  const byRank = (left: T, right: T) =>
    (rank.get(keyOf(left)) ?? orderedKeys.length) - (rank.get(keyOf(right)) ?? orderedKeys.length);
  // Hermes, which runs both mobile apps, has no Array#toSorted.
  if (scopeOf === undefined) return [...rows].sort(byRank);
  const ranked = new Set(rows.filter((row) => rank.has(keyOf(row))).map(scopeOf));
  if (ranked.size === 0) return rows;
  const queues = new Map<string, { readonly rows: ReadonlyArray<T>; next: number }>();
  for (const scope of ranked)
    queues.set(scope, {
      rows: rows.filter((row) => scopeOf(row) === scope).sort(byRank),
      next: 0,
    });
  return rows.map((row) => {
    const queue = queues.get(scopeOf(row));
    return queue === undefined ? row : (queue.rows[queue.next++] ?? row);
  });
}
