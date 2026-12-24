// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure planners derive command-stable identities without introducing asynchronous work into decisions.
import * as NodeCrypto from "node:crypto";

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, canonicalValue(entry)]),
    );
  }
  return value;
}

/** JSON with sorted object keys, so equal values always persist and hash identically. */
export const canonicalJson = (value: unknown): string => JSON.stringify(canonicalValue(value));
/** The name agents see. It is the same for every release of a plugin. */
export const featureToolName = (pluginId: string, localId: string): string =>
  `t3_plugin_${stableId(pluginId, localId).slice("feature-".length, "feature-".length + 16)}_${localId}`;
export const stableId = (...parts: ReadonlyArray<string>): string =>
  `feature-${NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;

const stableIdPattern = /^feature-[0-9a-f]{64}$/;
/** Whether an ID has the exact form `stableId` returns. Callers must not supply one of their own. */
export const isStableId = (id: string): boolean => stableIdPattern.test(id);
