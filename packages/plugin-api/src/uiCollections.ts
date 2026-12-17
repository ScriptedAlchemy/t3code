import * as Schema from "effect/Schema";

import { freezeContextData } from "./composerContext.ts";

export const SidebarCollectionField = Schema.Literals(["visibility", "order"]);
export type SidebarCollectionField = typeof SidebarCollectionField.Type;

/** A loaded, host-authorized thread. Keys identify rows; they are not navigation commands. */
export interface SidebarCollectionThread {
  readonly key: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly title: string;
  readonly parentThreadId: string | null;
  readonly policy: {
    readonly pluginId: string;
    readonly localId: string;
  };
}

export interface SidebarCollectionInput {
  readonly threads: ReadonlyArray<SidebarCollectionThread>;
  /** The routed row and its visible ancestor remain reachable even when a policy hides them. */
  readonly protectedKeys: ReadonlyArray<string>;
  /** Policies only see loaded rows. Their ordering and counts cannot describe unloaded history. */
  readonly hasUnloadedSettledThreads: boolean;
}

const Keys = Schema.Array(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024)));
export const SidebarCollectionPatch = Schema.Struct({
  hiddenKeys: Schema.optionalKey(Keys),
  /** A partial order of loaded rows. Unmentioned rows retain their relative host order. */
  orderedKeys: Schema.optionalKey(Keys),
});
export type SidebarCollectionPatch = typeof SidebarCollectionPatch.Type;
const decodePatch = Schema.decodeUnknownSync(SidebarCollectionPatch, { onExcessProperty: "error" });

export interface SidebarCollectionContribution {
  readonly localId: string;
  readonly kind: "sidebar.collection";
  readonly select: (input: SidebarCollectionInput) => SidebarCollectionPatch;
}

export interface SidebarCollectionPolicy {
  readonly id: string;
  readonly fields: ReadonlyArray<SidebarCollectionField>;
  readonly select: SidebarCollectionContribution["select"];
}

export interface SidebarCollectionResult {
  readonly hasPolicies: boolean;
  readonly filtersVisibility: boolean;
  readonly hiddenKeys: ReadonlySet<string>;
  readonly orderedKeys: ReadonlyArray<string>;
  readonly failedPolicies: ReadonlyArray<string>;
}

/** Pure collection policies run before host filtering and pagination, never inside row rendering. */
export function selectSidebarCollection(
  input: SidebarCollectionInput,
  policies: ReadonlyArray<SidebarCollectionPolicy>,
): SidebarCollectionResult {
  const keys = new Set(input.threads.map(({ key }) => key));
  const protectedKeys = new Set(input.protectedKeys);
  const hiddenKeys = new Set<string>();
  let orderedKeys: ReadonlyArray<string> = [];
  const failedPolicies: string[] = [];
  const captured = freezeContextData(structuredClone(input));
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
            (list.length > keys.size ||
              new Set(list).size !== list.length ||
              list.some((key) => !keys.has(key))),
        )
      )
        throw new Error("A sidebar collection policy returned an undeclared field or row.");
      for (const key of patch.hiddenKeys ?? []) {
        if (!protectedKeys.has(key)) hiddenKeys.add(key);
      }
      if (patch.orderedKeys !== undefined) orderedKeys = Object.freeze([...patch.orderedKeys]);
    } catch {
      failedPolicies.push(policy.id);
    }
  }
  return Object.freeze({
    hasPolicies: policies.length > 0,
    filtersVisibility: policies.some((policy) => policy.fields.includes("visibility")),
    hiddenKeys,
    orderedKeys,
    failedPolicies: Object.freeze(failedPolicies),
  });
}

/** Apply the policy's partial order within a host section before that section is paginated. */
export function orderSidebarCollection<T>(
  rows: ReadonlyArray<T>,
  orderedKeys: ReadonlyArray<string>,
  keyOf: (row: T) => string,
): ReadonlyArray<T> {
  if (orderedKeys.length === 0) return rows;
  const rank = new Map(orderedKeys.map((key, index) => [key, index]));
  return rows.toSorted(
    (left, right) =>
      (rank.get(keyOf(left)) ?? orderedKeys.length) -
      (rank.get(keyOf(right)) ?? orderedKeys.length),
  );
}
