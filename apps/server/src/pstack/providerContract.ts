// oxlint-disable effecttsgo/node-builtin-import -- The pack identity is hashed synchronously, off the server runtime.
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";

/** The only source of the pack. It is developed and published in ScriptedAlchemy/t3-plugins. */
export const PSTACK_PLUGIN_ID = "t3/pstack";
export const PSTACK_SKILL_PREFIX = "pstack:";
export const PSTACK_LAYOUT_VERSION = 4;

/**
 * What the pstack plugin answers. It only reads its own pack: T3 picks the directory, writes the
 * files, and checks them against the declared hash before publishing.
 */
export const PSTACK_PROVIDER_OPERATION = { localId: "pstack-pack", version: "1" } as const;

const Size = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** `null` asks for the index; a number asks for the file bytes from that offset. */
export const PstackProviderRequest = Schema.Struct({ offset: Schema.NullOr(Size) });

const PstackProviderIndex = Schema.Struct({
  version: Schema.String,
  hash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/)),
  /** In pack order. Their bytes, concatenated, are what offsets address. */
  files: Schema.Array(
    Schema.Struct({ path: Schema.String, executable: Schema.Boolean, size: Size }),
  ),
});

/** Base64 of a non-empty slice of the concatenated file bytes. */
const PstackProviderChunk = Schema.Struct({ data: Schema.String });

export const PstackProviderResponse = Schema.Union([PstackProviderIndex, PstackProviderChunk]);

/** The pack identity: paths, executable flags and bytes, in pack order. */
export function pstackHash(
  entries: Iterable<{
    readonly packPath: string;
    readonly executable: boolean;
    readonly bytes: Uint8Array;
  }>,
): string {
  const hash = NodeCrypto.createHash("sha256").update(`${PSTACK_LAYOUT_VERSION}:`);
  for (const entry of entries) {
    hash.update(JSON.stringify([entry.packPath, entry.executable, entry.bytes.length]));
    hash.update(entry.bytes);
  }
  return hash.digest("hex").slice(0, 16);
}
