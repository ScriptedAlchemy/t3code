// oxlint-disable effecttsgo/node-builtin-import -- The pack identity is hashed synchronously, off the server runtime.
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";

export const SKILL_PACK_LAYOUT_VERSION = 4;

const Size = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const SkillPackProviderIndex = Schema.Struct({
  version: Schema.String,
  hash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/)),
  /** In pack order. Their bytes, concatenated, are what offsets address. */
  files: Schema.Array(
    Schema.Struct({ path: Schema.String, executable: Schema.Boolean, size: Size }),
  ),
});

/** Base64 of a non-empty slice of the concatenated file bytes. */
const SkillPackProviderChunk = Schema.Struct({ data: Schema.String });

export const SkillPackProviderResponse = Schema.Union([
  SkillPackProviderIndex,
  SkillPackProviderChunk,
]);

/** The pack identity: paths, executable flags and bytes, in pack order. */
export function skillPackHash(
  entries: Iterable<{
    readonly packPath: string;
    readonly executable: boolean;
    readonly bytes: Uint8Array;
  }>,
): string {
  const hash = NodeCrypto.createHash("sha256").update(`${SKILL_PACK_LAYOUT_VERSION}:`);
  for (const entry of entries) {
    hash.update(JSON.stringify([entry.packPath, entry.executable, entry.bytes.length]));
    hash.update(entry.bytes);
  }
  return hash.digest("hex").slice(0, 16);
}
