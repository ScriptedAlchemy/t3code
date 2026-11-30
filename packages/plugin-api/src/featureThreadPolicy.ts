import { ThreadKindDeclaration } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const FeatureThreadKindDeclaration = ThreadKindDeclaration;
export type FeatureThreadKindDeclaration = typeof FeatureThreadKindDeclaration.Type;

export interface FeatureThreadKindImplementation {
  readonly declaration: FeatureThreadKindDeclaration;
  readonly config: Schema.Codec<unknown, unknown>;
}

const Implementation = Schema.Struct({
  declaration: FeatureThreadKindDeclaration,
  config: Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
    Schema.isSchema(value),
  ),
});
const decodeImplementation = Schema.decodeUnknownSync(Implementation, {
  onExcessProperty: "error",
});

export function validateFeatureThreadKindImplementation(
  value: unknown,
  declaration: FeatureThreadKindDeclaration,
): FeatureThreadKindImplementation {
  const implementation = decodeImplementation(value);
  const actual = implementation.declaration;
  if (
    actual.localId !== declaration.localId ||
    actual.contractVersion !== declaration.contractVersion ||
    actual.configVersion !== declaration.configVersion ||
    actual.routing.type !== declaration.routing.type ||
    actual.routing.localId !== declaration.routing.localId ||
    actual.routing.contractVersion !== declaration.routing.contractVersion ||
    actual.continuation.type !== declaration.continuation.type ||
    actual.continuation.localId !== declaration.continuation.localId ||
    actual.continuation.contractVersion !== declaration.continuation.contractVersion
  )
    throw new Error("A feature exported a different thread kind declaration.");
  return implementation;
}
