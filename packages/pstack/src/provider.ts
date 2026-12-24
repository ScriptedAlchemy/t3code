import * as Schema from "effect/Schema";

/**
 * What an installed pstack provider answers. It only reads its own pack: T3 picks the
 * directory, writes the files, and checks them against the declared hash before publishing.
 */
export const PSTACK_PROVIDER_OPERATION = { localId: "pstack-pack", version: "1" } as const;

const Size = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** `null` asks for the index; a number asks for the file bytes from that offset. */
export const PstackProviderRequest = Schema.Struct({ offset: Schema.NullOr(Size) });

export const PstackProviderIndex = Schema.Struct({
  version: Schema.String,
  hash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/)),
  /** In pack order. Their bytes, concatenated, are what offsets address. */
  files: Schema.Array(
    Schema.Struct({ path: Schema.String, executable: Schema.Boolean, size: Size }),
  ),
});

/** Base64 of a non-empty slice of the concatenated file bytes. */
export const PstackProviderChunk = Schema.Struct({ data: Schema.String });

export const PstackProviderResponse = Schema.Union([PstackProviderIndex, PstackProviderChunk]);
